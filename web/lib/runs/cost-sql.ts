import "server-only";

import { sql } from "drizzle-orm";

import { runCostRollups } from "@/lib/db/schema";

// Cost-budget governance: the budget token total is the SUM of the four BASE
// token columns (the resume* columns are a subset already folded into the base
// by addRecord, so they are NOT added here — adding them would double-count the
// resume tax).
export const baseTokenSumExpr = sql<number>`coalesce(sum(
  ${runCostRollups.inputTokens}::bigint
  + ${runCostRollups.outputTokens}
  + ${runCostRollups.cacheReadTokens}
  + ${runCostRollups.cacheCreationTokens}
), 0)`;
