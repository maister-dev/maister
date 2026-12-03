import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { runMessages } from "@/lib/db/schema";
import {
  scratchTranscriptAssistantPredicate,
  scratchTranscriptClearPredicate,
} from "@/lib/db/scratch-transcript-predicates";
import { isScratchTranscriptClearCommand } from "@/lib/scratch-runs/commands";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const runId = "scratch-boundary-history";
// Check the server predicate against the existing JavaScript command on each
// ECMAScript whitespace code point and neighboring non-whitespace characters.
const candidates = [
  ...Array.from({ length: 0x10000 }, (_, code) =>
    String.fromCharCode(code),
  ).filter((character) => character.trim() === ""),
  "\u0085",
  "\u180e",
  "\u200b",
  "\u2060",
].map((character) => character + "/clear" + character);
let database: StartedPostgresTestDb;

beforeAll(async () => {
  database = await startMainPostgresTestDbUpTo(
    { databaseName: "scratch_boundary_lookup" },
    "0434_r1_scratch_question_owner",
  );
  const { db } = database;

  await declareCurrentTestDatabaseWriter(database);
  const projectId = await seedProject(db, {
    slug: "scratch-boundary",
    repoPath: "/tmp/scratch-boundary",
  });
  await seedRun(db, {
    id: runId,
    projectId,
    runKind: "scratch",
    status: "Running",
  });
  // Seed with the predecessor column list. Current Drizzle insert shapes also
  // include the later Scratch sender column.
  await db.execute(sql`
    INSERT INTO run_messages (id, run_id, sequence, role, content)
    VALUES ${sql.join(
      candidates.map(
        (content, sequence) =>
          sql`(${`message-${sequence}`}, ${runId}, ${sequence}, 'user', ${content})`,
      ),
      sql`, `,
    )}
  `);
  await db.execute(sql`
    INSERT INTO run_messages (id, run_id, sequence, role, via_operation_id, content)
    VALUES ('private', ${runId}, 100, 'user', 'scratch-ask:hidden', '/clear'),
           ('answer', ${runId}, 101, 'assistant', NULL, 'response')
  `);
  await db.execute(sql`
    INSERT INTO run_messages (id, run_id, sequence, role, content)
    SELECT 'tool-' || n, ${runId}, n, 'tool', 'tool result'
    FROM generate_series(102, 12101) AS n
  `);
  await applyMainMigration(db, "0435_scratch_transcript_boundaries");
  await db.execute(sql`ANALYZE run_messages`);
}, 300_000);

afterAll(async () => database?.stop());

it("indexes visible historical clear commands with the same whitespace rules as the client", async () => {
  const matches = await database.db
    .select({ sequence: runMessages.sequence })
    .from(runMessages)
    .where(
      and(
        eq(runMessages.runId, runId),
        scratchTranscriptClearPredicate(runMessages),
      ),
    )
    .orderBy(runMessages.sequence);

  expect(matches.map((row) => row.sequence)).toEqual(
    candidates.flatMap((content, sequence) =>
      isScratchTranscriptClearCommand(content) ? [sequence] : [],
    ),
  );
});

it.each([
  [
    "run_messages_scratch_clear_idx",
    scratchTranscriptClearPredicate,
    { sequence: runMessages.sequence },
  ],
  [
    "run_messages_scratch_assistant_idx",
    scratchTranscriptAssistantPredicate,
    {
      content: runMessages.content,
      viaOperationId: runMessages.viaOperationId,
    },
  ],
] as const)(
  "seeks the latest boundary through %s past 12,000 newer tool rows",
  async (index, predicate, fields) => {
    const lookup = database.db
      .select(fields)
      .from(runMessages)
      .where(and(eq(runMessages.runId, runId), predicate(runMessages)))
      .orderBy(desc(runMessages.sequence))
      .limit(1);
    const plan = await database.db.execute<{ "QUERY PLAN": string }>(
      sql`EXPLAIN (ANALYZE, BUFFERS) ${lookup}`,
    );
    const lines = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");

    expect(lines).toContain(`using ${index}`);
    expect(lines).not.toMatch(/Sort|Seq Scan/);
  },
);
