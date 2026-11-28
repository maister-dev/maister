import "server-only";

import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
  runDisclosureGovernedSql,
} from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import {
  productRunArchives,
  projects,
  runs,
  scratchRuns,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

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

export interface ProjectConversation {
  id: string;
  title: string | null;
  href: string;
  task: { key: string; href: string } | null;
}

export interface ConversationPage {
  items: ProjectConversation[];
  next: string | null;
}

export async function getProjectConversations(
  projectId: string,
  archived: boolean,
  cursor?: string,
): Promise<ConversationPage> {
  const viewer = await requireActiveSession();
  await requireProjectAction(projectId, "readRepoFiles");
  const started = performance.now();
  const db = getDb();
  let position: z.infer<typeof cursorSchema> | null = null;
  if (cursor) {
    try {
      if (cursor.length > 1024) throw new Error("cursor size");
      position = cursorSchema.parse(
        JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
      );
      if (
        position.viewer !== viewer.id ||
        position.project !== projectId ||
        position.archived !== archived
      ) {
        throw new Error("cursor scope");
      }
    } catch {
      throw new MaisterError("CONFIG", "Invalid conversation cursor");
    }
  }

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
    })
    .from(runs)
    .innerJoin(
      projects,
      and(eq(runs.projectId, projects.id), isNull(projects.archivedAt)),
    )
    .leftJoin(scratchRuns, eq(runs.id, scratchRuns.runId))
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
        archived
          ? isNotNull(productRunArchives.runId)
          : isNull(productRunArchives.runId),
        position
          ? sql`(${sortAt}, ${runs.id}) < (${position.position}::timestamptz, ${position.id})`
          : undefined,
      ),
    )
    .orderBy(desc(sortAt), desc(runs.id))
    .limit(100);

  const items: ProjectConversation[] = [];
  let next: string | null = null;
  for (const [index, row] of rows.entries()) {
    try {
      if (row.governed) {
        await assertRunKnowledgeDisclosure(
          db,
          { kind: "user", userId: viewer.id },
          row.id,
        );
      }
    } catch (error) {
      if (isRunKnowledgeUnavailable(error)) continue;
      throw error;
    }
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
    });
    if (items.length === 25) {
      if (index < rows.length - 1 || rows.length === 100) {
        next = Buffer.from(
          JSON.stringify({
            viewer: viewer.id,
            project: projectId,
            archived,
            position: row.sortAt,
            id: row.id,
          }),
        ).toString("base64url");
      }
      break;
    }
  }
  log.debug(
    {
      projectId,
      viewerId: viewer.id,
      archived,
      count: items.length,
      cursor: Boolean(cursor),
      durationMs: performance.now() - started,
    },
    "project conversations read",
  );
  return { items, next };
}
