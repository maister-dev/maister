import "server-only";

import type { Logger } from "pino";
import type { Db } from "./db";

import { redactPrivateLogger } from "./private-logger";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { runs } from "@/lib/db/schema";

/** Missing Run evidence cannot authorize sharing identifiers in diagnostics. */
export async function runLogger(
  db: Db,
  runId: string,
  logger: Logger,
): Promise<Logger> {
  const [shared] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(sharedRunById(runId));
  return shared ? logger : redactPrivateLogger(logger);
}
