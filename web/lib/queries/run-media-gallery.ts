import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, desc, eq, sql } from "drizzle-orm";

import { executionRuntimeObjects, mediaPublications } from "@/lib/db/schema";
import { contentDigest } from "@/lib/evaluations/digest";
import { decodeKeysetCursor, encodeKeysetCursor } from "@/lib/keyset-cursor";
import { visualEvidence } from "@/lib/media-review/visual-evidence";
import {
  authorizeRunMediaReader,
  visibleRunMediaSource,
} from "@/lib/services/workspace-media";

const scopeName = "maister.run-media-gallery.v1";
const pageSize = 12;
const mediaName = sql<string>`coalesce(${mediaPublications.sourceWitness}->>'displayName', ${mediaPublications.sourceWitness}->>'name')`;

export async function readRunMediaGallery(
  db: Db,
  runId: string,
  userId: string,
  after?: string,
) {
  const scope = contentDigest({ runId, userId });
  const cursor = after
    ? decodeKeysetCursor(scopeName, after, scope)
    : undefined;

  return db.transaction(async (tx) => {
    await authorizeRunMediaReader(runId, userId)(tx);
    const rows = await tx
      .select({
        attachmentId: mediaPublications.id,
        name: mediaName,
        mediaType: sql<string>`${mediaPublications.verifiedMediaType}`,
        evidence: sql<unknown>`${mediaPublications.sourceWitness}->'visualEvidence'`,
        cursorAt: sql<string>`to_char(${mediaPublications.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(mediaPublications)
      .innerJoin(
        executionRuntimeObjects,
        and(
          eq(executionRuntimeObjects.id, mediaPublications.objectId),
          eq(executionRuntimeObjects.runId, mediaPublications.runId),
          eq(executionRuntimeObjects.generation, mediaPublications.generation),
          eq(executionRuntimeObjects.sha256, mediaPublications.sha256),
          eq(executionRuntimeObjects.sizeBytes, mediaPublications.sizeBytes),
          eq(executionRuntimeObjects.state, "available"),
        ),
      )
      .where(
        and(
          eq(mediaPublications.runId, runId),
          eq(mediaPublications.state, "available"),
          visibleRunMediaSource(runId),
          sql`${mediaName} is not null`,
          sql`${mediaPublications.verifiedMediaType} is not null`,
          cursor
            ? sql`(${mediaPublications.createdAt}, ${mediaPublications.id}) < (${cursor.at}::timestamptz, ${cursor.id})`
            : undefined,
        ),
      )
      .orderBy(desc(mediaPublications.createdAt), desc(mediaPublications.id))
      .limit(pageSize + 1);
    const page = rows.slice(0, pageSize);
    const first = page[0];
    const last = page.at(-1);

    return {
      items: page.map(({ attachmentId, name, mediaType, evidence }) => {
        const role = visualEvidence.safeParse(evidence);
        return {
          attachmentId,
          name,
          mediaType,
          ...(role.success ? { visualEvidence: role.data } : {}),
        };
      }),
      nextCursor:
        rows.length > pageSize && first && last
          ? encodeKeysetCursor(scopeName, {
              version: 1,
              scope,
              at: last.cursorAt,
              id: last.attachmentId,
              upper: cursor?.upper ?? first.cursorAt,
            })
          : null,
    };
  });
}
