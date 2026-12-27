import "server-only";

import { sql } from "drizzle-orm";

import { agentContinuationEpisodes as episodes } from "@/lib/db/schema";

export const continuationObservation = sql<string>`md5(concat_ws(':',
  ${episodes.runId}, ${episodes.logicalKey}, ${episodes.assignmentId},
  ${episodes.assignmentEpoch}, extract(epoch from ${episodes.updatedAt})))`;
