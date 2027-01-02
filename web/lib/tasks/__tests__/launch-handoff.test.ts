import type { Db } from "@/lib/execution-host/db";
import type { PreparedTaskLaunch } from "@/lib/tasks/launch-intent";

import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  events,
  tryTakeSchedulerLockMock,
  tryAcquireTaskLaunchKeyLockMock,
  lockTaskLaunchProjectMock,
  tryLockTaskLaunchReservationMock,
  replayTaskLaunchMock,
  findCompetingOrdinaryReservationMock,
  lockTaskLaunchIsolationSettingsMock,
  declareStageDPlacementWriterMock,
  applyPreparedTaskLaunchMock,
} = vi.hoisted(() => ({
  events: [] as string[],
  tryTakeSchedulerLockMock: vi.fn(),
  tryAcquireTaskLaunchKeyLockMock: vi.fn(),
  lockTaskLaunchProjectMock: vi.fn(),
  tryLockTaskLaunchReservationMock: vi.fn(),
  replayTaskLaunchMock: vi.fn(),
  findCompetingOrdinaryReservationMock: vi.fn(),
  lockTaskLaunchIsolationSettingsMock: vi.fn(),
  declareStageDPlacementWriterMock: vi.fn(),
  applyPreparedTaskLaunchMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/maintenance/upgrade-fence", () => ({
  assertUpgradeMaintenanceAllows: vi.fn(),
}));
vi.mock("@/lib/scheduler/lock", () => ({
  takeSchedulerLock: vi.fn(),
  tryTakeSchedulerLock: tryTakeSchedulerLockMock,
}));
vi.mock("@/lib/tasks/launch-locks", () => ({
  lockTaskLaunchProject: lockTaskLaunchProjectMock,
  lockTaskLaunchReservation: vi.fn(),
  tryLockTaskLaunchReservation: tryLockTaskLaunchReservationMock,
}));
vi.mock("@/lib/tasks/launch-intent", () => ({
  acquireTaskLaunchKeyLock: vi.fn(),
  tryAcquireTaskLaunchKeyLock: tryAcquireTaskLaunchKeyLockMock,
  replayTaskLaunch: replayTaskLaunchMock,
  applyPreparedTaskLaunch: applyPreparedTaskLaunchMock,
}));
vi.mock("@/lib/tasks/primary-execution", () => ({
  findCompetingOrdinaryReservation: findCompetingOrdinaryReservationMock,
}));
vi.mock("@/lib/tasks/launch-isolation", () => ({
  lockTaskLaunchIsolationSettings: lockTaskLaunchIsolationSettingsMock,
}));
vi.mock("@/lib/db/stage-d-writer-capability", () => ({
  declareStageDPlacementWriter: declareStageDPlacementWriterMock,
}));

import * as schema from "@/lib/db/schema";
import { transferPredecessorTaskLaunchReservation } from "@/lib/tasks/launch-handoff";

const dialect = new PgDialect();

function sqlOf(query: unknown): string {
  return dialect
    .sqlToQuery(query as Parameters<PgDialect["sqlToQuery"]>[0])
    .sql.replace(/\s+/g, " ")
    .trim();
}

describe("transferPredecessorTaskLaunchReservation B2 lock_timeout reset and ADR-256 lock order", () => {
  beforeEach(() => {
    events.length = 0;
    vi.clearAllMocks();

    tryTakeSchedulerLockMock.mockImplementation(async () => {
      events.push("lock:scheduler");

      return true;
    });
    tryAcquireTaskLaunchKeyLockMock.mockImplementation(async () => {
      events.push("lock:requestKey");

      return true;
    });
    lockTaskLaunchProjectMock.mockImplementation(async () => {
      events.push("lock:projects");
    });
    tryLockTaskLaunchReservationMock.mockImplementation(async () => {
      events.push("lock:taskLaunchReservation");

      return true;
    });
    replayTaskLaunchMock.mockResolvedValue(null);
    findCompetingOrdinaryReservationMock.mockResolvedValue(null);
    lockTaskLaunchIsolationSettingsMock.mockImplementation(async () => {
      events.push("lock:isolationSettings");
    });
    declareStageDPlacementWriterMock.mockImplementation(async () => {
      events.push("write:declareStageDPlacementWriter");
    });
    applyPreparedTaskLaunchMock.mockImplementation(async () => {
      events.push("write:applyPreparedTaskLaunch");

      return {
        intentId: "intent-successor-1",
        state: "accepted",
      };
    });
  });

  it("acquires projects before taskLaunchReservation and resets SET LOCAL lock_timeout = '0' before post-lock settlement mutations", async () => {
    const tx = {
      execute: vi.fn(async (query: unknown) => {
        const text = sqlOf(query);

        if (text.includes("lock_timeout")) {
          events.push(`sql:${text}`);
        }

        return { rows: [] };
      }),
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === schema.workspaces) {
              return {
                for: () => Promise.resolve([]),
              };
            }
            if (table === schema.runs) {
              return {
                for: () =>
                  Promise.resolve([
                    {
                      id: "run-pred-1",
                      projectId: "proj-1",
                      taskId: "task-1",
                      status: "Done",
                      taskLaunchIntentId: null,
                    },
                  ]),
              };
            }
            if (table === schema.executionAssignments) {
              return {
                orderBy: () => ({
                  for: () => Promise.resolve([]),
                }),
              };
            }
            if (table === schema.hitlRequests) {
              return {
                orderBy: () => ({
                  limit: () => ({
                    for: () => Promise.resolve([]),
                  }),
                }),
              };
            }
            if (table === schema.tasks) {
              return {
                for: () =>
                  Promise.resolve([{ id: "task-1", status: "Done", revision: 2 }]),
              };
            }
            throw new Error("Unexpected select table");
          },
        }),
      }),
    };

    const db = {
      transaction: async <T>(fn: (inner: unknown) => Promise<T>): Promise<T> =>
        fn(tx),
    } as unknown as Db;

    const prepared = {
      kind: "prepared",
      authority: { principalKind: "user", userId: "user-1" },
      projectId: "proj-1",
      requestKey: "req-key-1",
      payloadDigest: "a".repeat(64),
      request: {
        taskId: "task-1",
        relaunchOfRunId: "run-pred-1",
      },
    } as unknown as PreparedTaskLaunch;

    const result = await transferPredecessorTaskLaunchReservation(db, {
      prepared,
      predecessorRunId: "run-pred-1",
      allowedPredecessorStatuses: ["Done"],
      handoffCause: "return_for_corrections",
      abandonReason: "return for corrections",
      verifySeed: async () => {
        events.push("verifySeed");
      },
      hooks: {
        beforeSuccessorInsert: async () => {
          events.push("hook:beforeSuccessorInsert");
        },
      },
    });

    expect(result.kind).toBe("transferred");

    // ADR-256 lock order: projects -> taskLaunchReservation.
    expect(events.indexOf("lock:projects")).toBeLessThan(
      events.indexOf("lock:taskLaunchReservation"),
    );

    // B2: 1ms guard is set for pre-settlement locks, then reset to '0' AFTER
    // lockTaskLaunchIsolationSettings and BEFORE settlement writers/hooks.
    const idx1ms = events.findIndex((e) => e.includes("lock_timeout = '1ms'"));
    const idxIso = events.indexOf("lock:isolationSettings");
    const idxReset = events.findIndex((e) => e.includes("lock_timeout = '0'"));
    const idxWriter = events.indexOf("write:declareStageDPlacementWriter");
    const idxBeforeInsert = events.indexOf("hook:beforeSuccessorInsert");
    const idxApply = events.indexOf("write:applyPreparedTaskLaunch");

    expect(idx1ms).toBeGreaterThan(-1);
    expect(idxReset).toBeGreaterThan(-1);
    expect(idx1ms).toBeLessThan(idxIso);
    expect(idxIso).toBeLessThan(idxReset);
    expect(idxReset).toBeLessThan(idxWriter);
    expect(idxWriter).toBeLessThan(idxBeforeInsert);
    expect(idxBeforeInsert).toBeLessThan(idxApply);
  });
});
