import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { loadRunStructuredAskProjections } from "@/lib/queries/run-detail/structured-ask-projection";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import { addProjectMember, seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDb: StartedPostgresTestDb;

beforeAll(async () => {
  testDb = await startMainPostgresTestDb({
    databaseName: "r4_phase4a_run_detail_test",
  });
}, 180_000);

afterAll(async () => {
  await testDb?.stop();
});

describe("Phase 4a run-detail structured-ask projection (real Postgres)", () => {
  it("skips DB queries completely when no pending HITL declares structuredAsk", async () => {
    const spy = vi.spyOn(testDb.pool, "query");

    try {
      const projection = await loadRunStructuredAskProjections(
        testDb.db,
        randomUUID(),
        {
          runId: randomUUID(),
          projectId: randomUUID(),
          pendingHitls: [
            {
              hitlRequestId: randomUUID(),
              schema: { review: true },
            } as never,
          ],
        },
      );

      expect(projection.structuredAskIds).toEqual([]);
      expect(projection.structuredAsks.size).toBe(0);
      expect(spy.mock.calls.length).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("loads declared structuredAsk requests from hitl_requests with bounded queries", async () => {
    const project = await seedProjectRow(testDb.db);
    const userId = await seedActiveUser(testDb.db, { role: "member" });

    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId,
      role: "member",
    });

    const runId = randomUUID();
    const hitlId = randomUUID();

    await testDb.db.insert(schema.runs).values({
      id: runId,
      projectId: project.id,
      runKind: "flow",
      status: "NeedsInput",
      flowVersion: "1.0.0",
    });

    const askSchema = {
      kind: "structured_ask",
      version: 1,
      fields: [{ id: "choice", kind: "text", label: "Choice", required: true }],
    };

    await testDb.db.insert(schema.hitlRequests).values({
      id: hitlId,
      runId,
      stepId: "ask-1",
      kind: "form",
      prompt: "Pick a choice",
      schema: askSchema,
    });

    const spy = vi.spyOn(testDb.pool, "query");

    try {
      const projection = await loadRunStructuredAskProjections(
        testDb.db,
        userId,
        {
          runId,
          projectId: project.id,
          pendingHitls: [
            {
              hitlRequestId: hitlId,
              schema: askSchema,
            } as never,
          ],
        },
      );

      expect(projection.structuredAskIds).toEqual([hitlId]);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      spy.mockRestore();
    }
  });
});
