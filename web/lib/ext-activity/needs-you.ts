import "server-only";

import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { HitlItem } from "@/lib/queries/hitl";
import type { NeedsYouItem } from "@/lib/ext-activity/types";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { and, inArray } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { getHitlInbox } from "@/lib/queries/hitl";
import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility-sql";

const { runs } = schema;

type Db = NodePgDatabase<typeof schema>;

function mapHitlItemToNeedsYouItem(item: HitlItem): NeedsYouItem {
  return {
    runId: item.runId,
    taskId: null,
    taskKey: item.taskRef,
    taskTitle: item.taskTitle,
    hitlRequestId: item.hitlRequestId,
    kind: item.kind,
    title: item.taskTitle ?? item.prompt,
    summary: item.prompt,
    requestedAt: new Date(item.createdAt),
    criticality: item.criticality,
  };
}

export async function listProjectNeedsYou(
  projectId: string,
  deps?: {
    db?: Db;
    recipient?: KnowledgeRecipient;
    viewerUserId?: string | null;
  },
): Promise<NeedsYouItem[]> {
  const inbox = await getHitlInbox(projectId, deps);
  let items = inbox.items;

  if (items.length > 0) {
    const client = deps?.db ?? getDb();

    if (typeof (client as { select?: unknown }).select === "function") {
      const runIds = [...new Set(items.map((item) => item.runId))];
      const visibleRows = await client
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            inArray(runs.id, runIds),
            runIdVisibleToViewerSql(runs.id, deps?.viewerUserId ?? null),
          ),
        );
      const visibleIds = new Set(visibleRows.map((row) => row.id));

      items = items.filter((item) => visibleIds.has(item.runId));
    }
  }

  return items.map(mapHitlItemToNeedsYouItem);
}
