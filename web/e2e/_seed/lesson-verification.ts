import { register } from "node:module";

import { drizzle } from "drizzle-orm/node-postgres";

import * as schema from "@/lib/db/schema";

import { createE2EDbPool } from "./db";

register(
  new URL("../../scripts/_server-only-shim.mjs", import.meta.url),
  import.meta.url,
);

/** Verify the returned report independently of the scripted ACP consumer. */
async function observeLesson() {
  const connection = process.env.DB_URL;

  if (
    !connection ||
    !/^\/private_receipt_[a-f0-9]{32}$/.test(new URL(connection).pathname)
  )
    throw new Error(
      "Lesson verification requires a disposable private receipt database",
    );
  const [runId, revisionId, userId] = process.argv.slice(2);
  const { assembleCompletedEvidence } =
    await import("@/lib/agent-conversations/evidence");
  const pool = createE2EDbPool(connection);

  try {
    const db = drizzle(pool, { schema });
    const {
      rows: [anchor],
    } = await pool.query(
      `SELECT project_id AS "projectId",source_agent_id AS "agentId",
        agent_link_id AS "agentLinkId",task_id AS "taskId"
        FROM runs WHERE id=$1`,
      [runId],
    );
    const packet = await assembleCompletedEvidence(db, {
      ...anchor,
      runId,
      userId,
    });

    return packet.sources.find(
      (s) => s.kind === "memory" && s.revision === revisionId,
    )?.memoryEvidence;
  } finally {
    await pool.end();
  }
}
process.stdout.write("ladder=" + JSON.stringify(await observeLesson()) + "\n");
