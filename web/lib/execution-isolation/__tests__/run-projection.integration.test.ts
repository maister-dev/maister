import { sql } from "drizzle-orm";
import { expect, it } from "vitest";

import { readRunIsolationProjection } from "@/lib/execution-isolation/run-projection";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { startMainPostgresTestDb } from "@/test-support/pg-container";

it("retains legacy Run slots as unverified without exposing host session names", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "run_isolation_projection",
  });

  try {
    const { db } = database;
    const { id: projectId } = await seedProjectRow(db);
    const runId = await seedRun(db, { projectId, runKind: "agent" });

    await db.execute(sql`
      INSERT INTO run_sessions (id, run_id, session_name, host_session_id)
      VALUES ('legacy-session', ${runId}, 'default', '/private/host-session')
    `);

    expect(await readRunIsolationProjection(db, runId)).toEqual({
      version: 1,
      slots: [
        {
          slotKey: expect.stringMatching(/^slot-[a-f0-9]{64}$/u),
          class: "legacy",
          os: null,
          workspace: null,
          status: "unverified",
          retirement: "unknown",
          limitingLayer: null,
          action: null,
        },
      ],
    });
  } finally {
    await database.stop();
  }
});
