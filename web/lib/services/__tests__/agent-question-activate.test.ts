import type { Db } from "@/lib/services/agent-question-types";

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import * as schema from "@/lib/db/schema";
import {
  activatePendingQuestion,
  markActivationFailed,
} from "@/lib/services/agent-question-activate";

const dialect = new PgDialect();

function sqlOf(expr: unknown): string {
  return dialect.sqlToQuery(expr as Parameters<PgDialect["sqlToQuery"]>[0]).sql;
}

describe("agent-question-activate B1 & B3 regressions", () => {
  function makeMarkFailedDb(opts: {
    sourceRun: { id: string; budgetState: Record<string, unknown> | null };
    otherOpen: Array<{ id: string }>;
    specialistAssignmentId?: string | null;
  }) {
    const events: string[] = [];
    const whereSqls: Array<{ kind: string; sql: string }> = [];
    let hitlSelectCalls = 0;

    const tx = {
      select: () => ({
        from: (table: unknown) => ({
          where: (predicate: unknown) => {
            const sqlText = sqlOf(predicate);

            if (table === schema.hitlRequests) {
              hitlSelectCalls += 1;
              if (hitlSelectCalls === 1) {
                events.push("select:hitl:target");

                return Promise.resolve([{ runId: opts.sourceRun.id }]);
              }
              events.push("select:hitl:otherOpen");
              whereSqls.push({ kind: "otherOpen", sql: sqlText });

              return {
                limit: () => Promise.resolve(opts.otherOpen),
              };
            }
            if (table === schema.runs) {
              return {
                for: (mode: string) => {
                  events.push(`select:runs:for:${mode}`);

                  return Promise.resolve([opts.sourceRun]);
                },
              };
            }
            throw new Error("Unexpected select table");
          },
        }),
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: (predicate: unknown) => {
            const sqlText = sqlOf(predicate);

            if (table === schema.hitlRequests) {
              events.push("update:hitl:failed");

              return {
                returning: () =>
                  Promise.resolve([
                    {
                      runId: opts.sourceRun.id,
                      specialistAssignmentId:
                        opts.specialistAssignmentId ?? null,
                    },
                  ]),
              };
            }
            if (table === schema.runs) {
              events.push(`update:runs:${String(values.status)}`);
              whereSqls.push({ kind: "updateRuns", sql: sqlText });

              return Promise.resolve([]);
            }
            throw new Error("Unexpected update table");
          },
        }),
      }),
      execute: vi.fn(async (query: unknown) => {
        const text = sqlOf(query);

        if (text.includes("specialist_assignments")) {
          events.push("execute:specialist_assignments");
        }

        return { rows: [] };
      }),
    };

    const db = {
      transaction: async <T>(fn: (inner: unknown) => Promise<T>): Promise<T> =>
        fn(tx),
    } as unknown as Db;

    return { db, events, whereSqls };
  }

  it("B1: locks runs FOR UPDATE before mutating hitl_requests and uses IS DISTINCT FROM 'failed' so open permission rows preserve NeedsInput", async () => {
    const { db, events, whereSqls } = makeMarkFailedDb({
      sourceRun: { id: "run-1", budgetState: null },
      otherOpen: [{ id: "hitl-open-permission" }],
      specialistAssignmentId: "sa-1",
    });

    await markActivationFailed(db, "hitl-ask-1");

    expect(events.indexOf("select:runs:for:update")).toBeLessThan(
      events.indexOf("update:hitl:failed"),
    );
    expect(whereSqls.find((w) => w.kind === "otherOpen")?.sql).toContain(
      "IS DISTINCT FROM 'failed'",
    );
    expect(events).not.toContain("update:runs:Running");
    expect(events).not.toContain("execute:specialist_assignments");
  });

  it("B1: preserves NeedsInput and specialist assignment status when pauseCheckpoint is set on budgetState", async () => {
    const { db, events } = makeMarkFailedDb({
      sourceRun: {
        id: "run-1",
        budgetState: { pauseCheckpoint: { requestId: "cp-1" } },
      },
      otherOpen: [],
      specialistAssignmentId: "sa-1",
    });

    await markActivationFailed(db, "hitl-ask-1");

    expect(events).not.toContain("update:runs:Running");
    expect(events).not.toContain("execute:specialist_assignments");
  });

  it("B1: guards the Running flip with pauseCheckpoint IS NULL when no other open HITL rows exist", async () => {
    const { db, events, whereSqls } = makeMarkFailedDb({
      sourceRun: { id: "run-1", budgetState: null },
      otherOpen: [],
      specialistAssignmentId: "sa-1",
    });

    await markActivationFailed(db, "hitl-ask-1");

    expect(events).toContain("update:runs:Running");
    expect(events).toContain("execute:specialist_assignments");
    expect(whereSqls.find((w) => w.kind === "updateRuns")?.sql).toContain(
      "pauseCheckpoint",
    );
  });

  it("B3: activatePendingQuestion acquires locks in canonical order projects FOR SHARE -> runs FOR UPDATE -> hitl_requests FOR UPDATE -> tasks FOR UPDATE", async () => {
    const lockOrder: string[] = [];
    let runsSelectCalls = 0;

    const tx = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === schema.runs) {
              runsSelectCalls += 1;
              if (runsSelectCalls === 1) {
                lockOrder.push("select:runs:projectId");

                return Promise.resolve([{ projectId: "proj-1" }]);
              }

              return {
                for: (mode: string) => {
                  lockOrder.push(`lock:runs:${mode}`);

                  return Promise.resolve([
                    {
                      id: "run-1",
                      projectId: "proj-1",
                      companyId: null,
                      taskId: "task-1",
                      status: "NeedsInput",
                      runKind: "agent",
                      agentKind: null,
                      executionRole: "primary",
                    },
                  ]);
                },
              };
            }
            if (table === schema.projects) {
              return {
                for: (mode: string) => {
                  lockOrder.push(`lock:projects:${mode}`);

                  return Promise.resolve([{ id: "proj-1" }]);
                },
              };
            }
            if (table === schema.hitlRequests) {
              return {
                for: (mode: string) => {
                  lockOrder.push(`lock:hitl_requests:${mode}`);

                  return Promise.resolve([
                    {
                      id: "hitl-1",
                      runId: "run-1",
                      kind: "agent_question",
                      activationState: "pending_termination",
                      supersededAt: null,
                      stepId: "step-1",
                      schema: {},
                    },
                  ]);
                },
              };
            }
            if (table === schema.tasks) {
              return {
                for: (mode: string) => {
                  lockOrder.push(`lock:tasks:${mode}`);

                  return Promise.resolve([{ id: "task-1" }]);
                },
              };
            }
            throw new Error("Unexpected table");
          },
        }),
      }),
    };

    const db = {
      transaction: async <T>(fn: (inner: unknown) => Promise<T>): Promise<T> =>
        fn(tx),
    } as unknown as Db;

    const result = await activatePendingQuestion(
      {
        id: "hitl-1",
        runId: "run-1",
        taskId: "task-1",
        activationState: "pending_termination",
        created: true,
      },
      db,
      undefined,
      201,
    );

    expect(result).toBe("pending");
    expect(lockOrder).toEqual([
      "select:runs:projectId",
      "lock:projects:share",
      "lock:runs:update",
      "lock:hitl_requests:update",
      "lock:tasks:update",
    ]);
  });
});
