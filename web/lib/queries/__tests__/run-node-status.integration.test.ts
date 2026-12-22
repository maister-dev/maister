import { randomUUID } from "node:crypto";

import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { seedQueryGraph } from "@/test-support/graph-run-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let getRunNodeStatuses: typeof import("@/lib/queries/run-node-status").getRunNodeStatuses;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "run_node_status_test",
  });

  db = testDatabase.db;

  ({ getRunNodeStatuses } = await import("@/lib/queries/run-node-status"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

function seedRun(): ReturnType<typeof seedQueryGraph> {
  return seedQueryGraph(db, {
    projectName: "Node Status Test",
    title: "t",
    prompt: "p",
    status: "Running",
    currentStepId: "checks",
  });
}

describe("getRunNodeStatuses (integration)", () => {
  it("reads an unstarted graph in one statement without reconciling cost", async () => {
    const { runId } = await seedRun();
    const queries = vi.spyOn(testDatabase.pool, "query");

    try {
      expect(await getRunNodeStatuses(runId)).toEqual({
        currentStepId: "checks",
        runStatus: "Running",
        preparationStage: null,
        nodes: {},
      });
      expect(queries).toHaveBeenCalledTimes(1);
    } finally {
      queries.mockRestore();
    }
  });

  it("reflects a fresh node_attempts row's status, its blocking-gate rollup, and the run's currentStepId/status", async () => {
    const { runId } = await seedRun();

    const checksAttemptId = randomUUID();

    await db.insert(schema.nodeAttempts).values({
      id: checksAttemptId,
      runId,
      nodeId: "checks",
      nodeType: "check",
      attempt: 1,
      status: "Failed",
      startedAt: new Date("2026-06-01T10:00:00.000Z"),
    });
    await db.insert(schema.gateResults).values({
      id: randomUUID(),
      runId,
      nodeAttemptId: checksAttemptId,
      gateId: "lint",
      kind: "command_check",
      mode: "blocking",
      status: "failed",
      verdict: { verdict: "fail" },
      createdAt: new Date("2026-06-01T10:00:30.000Z"),
    });

    const result = await getRunNodeStatuses(runId);

    expect(result.runStatus).toBe("Running");
    expect(result.currentStepId).toBe("checks");
    expect(result.nodes.checks.status).toBe("Failed");
    expect(result.nodes.checks.attempt).toBe(1);
    expect(result.nodes.checks.gates).toEqual([
      { blocking: true, status: "failed" },
    ]);
    expect(result.nodes.checks.rollup).toBe("failed");
  });

  it("keeps the highest-attempt status for a node with multiple attempts", async () => {
    const { runId } = await seedRun();

    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Failed",
      startedAt: new Date("2026-06-01T11:00:00.000Z"),
    });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 2,
      status: "Succeeded",
      startedAt: new Date("2026-06-01T11:05:00.000Z"),
    });

    const result = await getRunNodeStatuses(runId);

    expect(result.nodes.implement.status).toBe("Succeeded");
    expect(result.nodes.implement.attempt).toBe(2);
  });
});
