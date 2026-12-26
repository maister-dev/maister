import "server-only";

import { and, isNotNull, isNull, or, sql } from "drizzle-orm";

import { hitlRequests } from "@/lib/db/schema";

/** Structured Scratch questions follow their private conversation owner before any Inbox count. */
export function visibleScratchQuestion(authorId?: string | null) {
  return or(
    isNull(hitlRequests.scratchQuestionSource),
    authorId
      ? and(
          isNotNull(hitlRequests.scratchQuestionReadyAt),
          isNull(hitlRequests.supersededAt),
          isNull(hitlRequests.respondedAt),
          sql`exists (
        select 1 from scratch_runs sq join runs sr on sr.id = sq.run_id
        where sq.run_id = ${hitlRequests.runId} and sq.created_by_user_id = ${authorId}
          and sq.dialog_status = 'NeedsInput' and sr.status = 'NeedsInput'
      )`,
        )
      : sql`false`,
  );
}
