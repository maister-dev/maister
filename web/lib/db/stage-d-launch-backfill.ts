import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { sql } from "drizzle-orm";
import pino from "pino";

const log = pino({ name: "stage-d-request-backfill" });

export const STAGE_D_LAUNCH_REQUEST_VALIDATION =
  "0459_stage_d_validate_launch_requests";

type BackfillPage = {
  afterIntentId: string | null;
  scanned: string;
  complete: boolean;
};

export async function backfillStageDLaunchRequestPage(
  db: Pick<NodePgDatabase, "execute">,
  limit: number,
): Promise<BackfillPage> {
  const {
    rows: [page],
  } = await db.execute<BackfillPage>(sql`
    SELECT after_intent_id AS "afterIntentId", scanned::text, complete
    FROM backfill_stage_d_launch_requests(${limit})
  `);

  if (!page)
    throw new Error("Stage D launch request backfill returned no progress row");

  log[page.complete ? "info" : "debug"](
    page,
    "Stage D launch request backfill page committed",
  );

  return page;
}
