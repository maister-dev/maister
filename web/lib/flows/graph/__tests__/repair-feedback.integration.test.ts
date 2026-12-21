import type { NodeAttempt } from "@/lib/db/schema";
import type { SupervisorEvent } from "@/lib/execution-host";

import { resolve } from "node:path";

import { asc, eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeDb } from "@/lib/db/client";
import { runFlow } from "@/lib/flows/runner";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
} from "@/test-support/fake-execution-host";
import {
  schema,
  seedGraphRun as seedGraphRunShared,
} from "@/test-support/graph-run-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const FIXTURE_PATH = resolve(__dirname, "_fixtures/m26-output-flow");
const OPEN = "```json maister:output";
const CLOSE = "```";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "repair_feedback_test",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await closeDb();
  await testDatabase?.stop();
});

async function runMismatchCase(promptTemplate: string) {
  const manifest = {
    schemaVersion: 1,
    name: "legacy-feedback",
    compat: { engine_min: "3.7.0" },
    nodes: [
      {
        id: "extract",
        type: "ai_coding",
        action: { prompt: promptTemplate },
        output: {
          result: {
            schema: "./schemas/result.json",
            required: true,
            on_mismatch: "retry",
          },
        },
        rework: {
          allowedTargets: ["extract"],
          workspacePolicies: ["keep"],
          maxLoops: 2,
          commentsVar: "fix_notes",
        },
        transitions: { success: "done" },
      },
    ],
  };

  const seeded = await seedGraphRunShared(db, manifest, {
    flowRefId: "rf",
    installedPath: FIXTURE_PATH,
    flowRevision: true,
  });

  const prompts: string[] = [];
  const fake = createFakeExecutionHost();

  fake.setPromptBehavior(async (ctx) => {
    prompts.push(ctx.envelope.payload.prompt);
    const text =
      prompts.length === 1
        ? `${OPEN}\n{"score":1}\n${CLOSE}\n`
        : `${OPEN}\n{"verdict":"ok"}\n${CLOSE}\n`;

    fake.pushEvent(ctx.sessionId, {
      type: "session.update",
      sessionId: ctx.sessionId,
      monotonicId: 1,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    } as SupervisorEvent);
    fake.pushEvent(ctx.sessionId, {
      type: "session.exited",
      sessionId: ctx.sessionId,
      monotonicId: 2,
      exitCode: 0,
    } as SupervisorEvent);

    return { stopReason: "end_turn", meta: null };
  });

  const { hosts } = await fakeExecutionHosts(db, { fake, runId: seeded.runId });

  await runFlow(seeded.runId, {
    db,
    runtimeRoot: seeded.runtimeRoot,
    executionHosts: hosts,
  });

  const attempts = (await db
    .select()
    .from(schema.nodeAttempts)
    .where(eq(schema.nodeAttempts.runId, seeded.runId))
    .orderBy(asc(schema.nodeAttempts.attempt))) as unknown as NodeAttempt[];

  return { prompts, attempts };
}

describe("IT-AOR-05 legacy on_mismatch automatic feedback delivery and dedup", () => {
  it("IT-AOR-05 delivers validation feedback once when commentsVar is omitted from action.prompt", async () => {
    const { prompts, attempts } = await runMismatchCase(
      "Extract JSON metadata without a placeholder.",
    );

    expect(attempts.map((a) => a.status)).toEqual(["Reworked", "Succeeded"]);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("UNTRUSTED_VALIDATION_DETAIL");
    expect(prompts[1]).toContain("UNTRUSTED_VALIDATION_DETAIL");
    expect(prompts[1]).toMatch(/verdict/);
    const occurrences = prompts[1].match(/UNTRUSTED_VALIDATION_DETAIL/g) ?? [];
    expect(occurrences).toHaveLength(2); // opening + closing fence once
  }, 60_000);

  it("IT-AOR-05 does not duplicate feedback when action.prompt already references commentsVar", async () => {
    const { prompts, attempts } = await runMismatchCase(
      "Extract JSON metadata.\nNotes: {{ fix_notes }}",
    );

    expect(attempts.map((a) => a.status)).toEqual(["Reworked", "Succeeded"]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toMatch(/Notes:.*verdict/);
    expect(prompts[1]).not.toContain("UNTRUSTED_VALIDATION_DETAIL");
  }, 60_000);
});
