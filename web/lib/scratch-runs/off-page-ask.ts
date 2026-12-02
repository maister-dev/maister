import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ScratchMessage } from "./dialog";

import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { hitlRequests, runMessages } from "@/lib/db/schema";
import {
  readTranscriptStructuredAsks,
  resolveTranscriptAskReferences,
} from "@/lib/runs/structured-ask-transcript";

/** Keep the open question reachable when its transcript marker is outside the reader's page. */
export async function readOffPageScratchAsk(
  db: Db,
  userId: string,
  runId: string,
  pageMessageIds: readonly string[],
): Promise<ScratchMessage | null> {
  const [marker] = await db
    .select({
      id: runMessages.id,
      sequence: runMessages.sequence,
      createdAt: runMessages.createdAt,
    })
    .from(hitlRequests)
    .innerJoin(
      runMessages,
      and(
        eq(runMessages.runId, hitlRequests.runId),
        isNull(runMessages.nodeAttemptId),
        eq(
          runMessages.projectionToolKey,
          sql`'structured-ask:' || ${hitlRequests.id}`,
        ),
        eq(runMessages.role, "system"),
      ),
    )
    .where(
      and(
        eq(hitlRequests.runId, runId),
        isNotNull(hitlRequests.scratchQuestionSource),
        isNotNull(hitlRequests.scratchQuestionReadyAt),
        isNull(hitlRequests.supersededAt),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.response),
      ),
    )
    .orderBy(desc(hitlRequests.createdAt), desc(hitlRequests.id))
    .limit(1);

  if (!marker || pageMessageIds.includes(marker.id)) return null;
  const asks = await readTranscriptStructuredAsks(db, runId, [marker.id]);
  const structuredAsk = asks.get(marker.id);

  if (!structuredAsk || structuredAsk.closed || structuredAsk.answer)
    return null;
  const [message] = await resolveTranscriptAskReferences(db, userId, runId, [
    {
      id: marker.id,
      runId,
      sequence: marker.sequence,
      createdAt: marker.createdAt.toISOString(),
      role: "system" as const,
      content: "{}",
      structuredAsk,
    },
  ]);

  return message;
}
