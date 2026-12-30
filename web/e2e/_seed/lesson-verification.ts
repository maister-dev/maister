import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { register } from "node:module";

import { drizzle } from "drizzle-orm/node-postgres";

import * as schema from "@/lib/db/schema";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";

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
  const { recordArtifact } = await import("@/lib/flows/graph/artifact-store");
  const pool = createE2EDbPool(connection);

  try {
    const db = drizzle(pool, { schema });
    const {
      rows: [entry],
    } = await pool.query(
      `
      SELECT r.project_id AS "projectId",r.source_agent_id AS "agentId",r.agent_link_id AS "agentLinkId",
      r.task_id AS "taskId",j.revision,j.schema_sha256 AS "schemaSha256",j.value,m.content_sha256 AS "contentSha256"
      FROM runs r JOIN run_results j ON j.run_id=r.id AND j.validity='valid'
      JOIN agent_memory_consultations m ON m.run_id=j.run_id AND m.returned_scope='note'
      WHERE r.id=$1 AND m.revision_id=$2`,
      [runId, revisionId],
    );
    const {
      projectId,
      agentId,
      agentLinkId,
      taskId,
      value,
      revision,
      schemaSha256,
      contentSha256,
    } = entry;
    const read = async () => {
      const packet = await assembleCompletedEvidence(db, {
        runId,
        userId,
        projectId,
        agentId,
        agentLinkId,
        taskId,
      });

      return packet.sources.find(
        (s) => s.kind === "memory" && s.revision === revisionId,
      )?.memoryEvidence;
    };
    const observed = [await read()];

    assert.equal(
      value.work.summary.split("\n")[0],
      "Release checklist: verify release signature, then deploy.",
    );
    const resultSha256 = computeRetainedResultDigest({
      runId,
      revision,
      schemaSha256,
      value,
    });
    const check = await recordArtifact(
      {
        id: randomUUID(),
        runId,
        nodeId: null,
        nodeAttemptId: null,
        kind: "test_report",
        producer: "gate",
        locator: {
          kind: "inline",
          text: JSON.stringify({
            status: "passed",
            revisionId,
            contentSha256,
            resultSha256,
          }),
        },
      },
      db,
    );

    observed.push(await read());
    await pool.query(
      "UPDATE artifact_instances SET validity='stale' WHERE id=$1",
      [check.id],
    );
    observed.push(await read());

    return observed;
  } finally {
    await pool.end();
  }
}
process.stdout.write("ladder=" + JSON.stringify(await observeLesson()) + "\n");
