import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";
import {
  advancePendingScratchInputPublications,
  publishScratchTurnInputCaptureById,
} from "@/lib/scratch-runs/input-publication";

const mockLockScratchRunRows = vi.hoisted(() => vi.fn());
const mockLockPublicationOwner = vi.hoisted(() => vi.fn());

vi.mock("@/lib/scratch-runs/turn-completion", () => ({
  lockScratchRunRows: mockLockScratchRunRows,
}));

vi.mock("@/lib/scratch-runs/publication-owner", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/scratch-runs/publication-owner")
    >();

  return {
    ...actual,
    lockPublicationOwner: mockLockPublicationOwner,
  };
});

const pgDialect = new PgDialect();

function compileSql(expr: unknown): string {
  if (!expr || typeof expr !== "object") return String(expr);

  return pgDialect.sqlToQuery(expr as never).sql;
}

function createHarness() {
  const baseNow = new Date("2026-12-18T12:00:00.000Z");
  const capture = {
    id: "cap-1",
    runId: "run-1",
    turnScopeKey: "launch",
    messageId: "msg-1",
    actorUserId: "user-1",
    executionAssignmentId: "assign-1",
    assignmentEpoch: 1,
    manifestDigest: "a".repeat(64),
    state: "staged" as "staged" | "publishing" | "published" | "abandoned" | "blocked",
    leaseToken: null as string | null,
    leaseExpiresAt: null as Date | null,
    attemptCount: 0,
    nextAttemptAt: null as Date | null,
    lastErrorCode: null as string | null,
    deadlineAt: new Date(baseNow.getTime() + 10 * 60_000),
    createdAt: baseNow,
    updatedAt: baseNow,
  };
  const assignment = {
    id: "assign-1",
    state: "active" as "active" | "released",
    epoch: 1,
    addressedStopRequestedAt: null as Date | null,
  };

  const updateHistory: Array<{
    values: Record<string, unknown>;
    whereSql: string;
    matched: boolean;
  }> = [];

  let dueReturned = false;

  const makeSelectChain = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      for: () => Promise.resolve(rows),
      then: (
        onFulfilled?: (value: unknown[]) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(onFulfilled, onRejected),
    };

    return chain;
  };

  const db = {
    select: vi.fn((shape: Record<string, unknown>) => {
      if ("captureId" in shape) {
        if (dueReturned) return makeSelectChain([]);
        dueReturned = true;

        return makeSelectChain([
          {
            captureId: capture.id,
            runId: capture.runId,
            attemptCount: capture.attemptCount,
            isExpired: false,
          },
        ]);
      }
      if ("runId" in shape && Object.keys(shape).length === 1) {
        return makeSelectChain([{ runId: capture.runId }]);
      }
      if ("capture" in shape && "leaseActive" in shape) {
        const leaseActive =
          capture.leaseExpiresAt !== null &&
          capture.leaseExpiresAt.getTime() > baseNow.getTime();

        return makeSelectChain([{ capture: { ...capture }, leaseActive }]);
      }
      if ("runStatus" in shape) {
        return makeSelectChain([
          {
            runStatus: "Pending",
            executionAssignmentId: assignment.id,
            assignmentState: assignment.state,
            assignmentEpoch: assignment.epoch,
            stoppedAt: assignment.addressedStopRequestedAt,
            preCreateStage: "pending_inputs",
          },
        ]);
      }

      return makeSelectChain([]);
    }),
    update: vi.fn(() => ({
      set: (values: Record<string, unknown>) => ({
        where: (whereClause: unknown) => {
          const whereSql = compileSql(whereClause);
          let matched = false;

          // Case 1: claimCaptureLease
          if (values.state === "publishing" && typeof values.leaseToken === "string") {
            capture.state = "publishing";
            capture.leaseToken = values.leaseToken;
            capture.leaseExpiresAt = new Date(baseNow.getTime() + 120_000);
            capture.attemptCount += 1;
            matched = true;
          }
          // Case 2: reschedule back to staged with exponential backoff
          else if (values.state === "staged") {
            const leaseStillActive =
              capture.state === "publishing" &&
              capture.leaseExpiresAt !== null &&
              capture.leaseExpiresAt.getTime() > baseNow.getTime();

            if (leaseStillActive) {
              capture.state = "staged";
              capture.leaseToken = null;
              capture.leaseExpiresAt = null;
              capture.lastErrorCode = (values.lastErrorCode as string) ?? null;
              capture.nextAttemptAt = new Date(baseNow.getTime() + 2_000);
              matched = true;
            }
          }
          // Case 3: finally lease expiry (conditional on Stop/inactive OR unconditional)
          else if ("leaseExpiresAt" in values && Object.keys(values).length === 1) {
            const isStopConditional = whereSql.includes(
              "addressed_stop_requested_at",
            );
            const stopOrInactive =
              assignment.addressedStopRequestedAt !== null ||
              assignment.state !== "active";

            if (
              capture.state === "publishing" &&
              (!isStopConditional || stopOrInactive)
            ) {
              capture.leaseExpiresAt = baseNow;
              matched = true;
            }
          }

          updateHistory.push({ values, whereSql, matched });

          const returningResult = matched ? [{ ...capture }] : [];

          return {
            returning: () => Promise.resolve(returningResult),
            then: (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown,
            ) => Promise.resolve(undefined).then(onFulfilled, onRejected),
            catch: (onRejected?: (reason: unknown) => unknown) =>
              Promise.resolve(undefined).catch(onRejected),
          };
        },
      }),
    })),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
  };

  mockLockPublicationOwner.mockImplementation(
    async (_tx: unknown, captureId: string, leaseToken: string) => {
      const leaseValid =
        capture.id === captureId &&
        capture.state === "publishing" &&
        capture.leaseToken === leaseToken &&
        capture.leaseExpiresAt !== null &&
        capture.leaseExpiresAt.getTime() > baseNow.getTime() &&
        assignment.state === "active" &&
        assignment.addressedStopRequestedAt === null;

      return leaseValid ? { capture: { ...capture } } : undefined;
    },
  );

  return { db, baseNow, capture, assignment, updateHistory };
}

describe("scratch input publication lease backoff vs Stop preemption", () => {
  beforeEach(() => {
    mockLockScratchRunRows.mockReset();
    mockLockScratchRunRows.mockResolvedValue(undefined);
    mockLockPublicationOwner.mockReset();
  });

  it("reschedules transient errors in advancePendingScratchInputPublications to staged with backoff > now", async () => {
    const { db, baseNow, capture, updateHistory } = createHarness();
    const executionHosts = {
      forAssignment: vi.fn().mockRejectedValue(
        new MaisterError("EXECUTOR_UNAVAILABLE", "Host offline"),
      ),
    };

    const progressed = await advancePendingScratchInputPublications(
      db as never,
      {
        now: baseNow,
        executionHosts: executionHosts as never,
      },
    );

    expect(progressed).toBe(true);
    expect(capture.state).toBe("staged");
    expect(capture.leaseToken).toBeNull();
    expect(capture.leaseExpiresAt).toBeNull();
    expect(capture.lastErrorCode).toBe("EXECUTOR_UNAVAILABLE");
    expect(capture.nextAttemptAt).not.toBeNull();
    expect(capture.nextAttemptAt!.getTime()).toBeGreaterThan(baseNow.getTime());

    // Verify the reschedule SQL actually computed backoff from nowExpr + interval.
    const reschedule = updateHistory.find((entry) => entry.values.state === "staged");

    expect(reschedule?.matched).toBe(true);
    expect(compileSql(reschedule?.values.nextAttemptAt)).toContain(
      "interval '1 millisecond'",
    );
  });

  it("still yields the lease immediately when Stop preempts an in-flight background publication", async () => {
    const { db, baseNow, capture, assignment, updateHistory } = createHarness();
    const executionHosts = {
      forAssignment: vi.fn().mockImplementation(async () => {
        // Stop arrives while the publisher is attempting to talk to the host.
        assignment.addressedStopRequestedAt = baseNow;
        throw new MaisterError("EXECUTOR_UNAVAILABLE", "Host offline");
      }),
    };

    const progressed = await advancePendingScratchInputPublications(
      db as never,
      {
        now: baseNow,
        executionHosts: executionHosts as never,
      },
    );

    // Stop preempted the publisher: lease was expired immediately (no 2m wait)
    // and capture was NOT rescheduled back to staged.
    expect(progressed).toBe(false);
    expect(capture.state).toBe("publishing");
    expect(capture.leaseExpiresAt).toEqual(baseNow);
    expect(
      updateHistory.some((entry) => entry.values.state === "staged"),
    ).toBe(false);
  });

  it("foreground publishScratchTurnInputCaptureById still unconditionally expires its lease on throw", async () => {
    const { db, baseNow, capture, updateHistory } = createHarness();
    const executionHosts = {
      forAssignment: vi.fn().mockRejectedValue(
        new MaisterError("EXECUTOR_UNAVAILABLE", "Foreground failure"),
      ),
    };

    await expect(
      publishScratchTurnInputCaptureById(db as never, capture.id, {
        now: baseNow,
        executionHosts: executionHosts as never,
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });

    expect(capture.leaseExpiresAt).toEqual(baseNow);
    const expiryUpdate = updateHistory.find(
      (entry) =>
        "leaseExpiresAt" in entry.values &&
        Object.keys(entry.values).length === 1,
    );

    expect(expiryUpdate?.matched).toBe(true);
    expect(expiryUpdate?.whereSql).not.toContain("addressed_stop_requested_at");
  });
});
