// M19 Phase 1 (T1.A): crashRunningRun — the Running → Crashed CAS used by
// reconciliation/GC when a Running row has lost its worktree, its agent
// session, or sits on a not-retry-safe CLI step. Mirrors crashResumedRun's
// shape but guards on status IN fromStatuses (default 'Running'; reconcile
// passes the status it classified an orphan in) and additionally clears
// current_step_id + resume_started_at.
//
// Unit-level proof: the .set payload (status/currentStepId/resumeStartedAt)
// and the WHERE guard (id + status IN fromStatuses), driven off the .returning()
// row count for the CAS-win vs CAS-miss branches. The real SQL-level CAS is
// re-proven against Postgres in state-transitions-crash.integration.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

// Record eq()/inArray() predicate calls without losing the real drizzle module.
const predicateCalls = vi.hoisted(() => ({
  eq: [] as Array<{ col: unknown; val: unknown }>,
  inArray: [] as Array<{ col: unknown; val: unknown }>,
}));

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();

  return {
    ...actual,
    eq: (col: unknown, val: unknown) => {
      predicateCalls.eq.push({ col, val });

      return { __eq: true, col, val };
    },
    inArray: (col: unknown, val: unknown) => {
      predicateCalls.inArray.push({ col, val });

      return { __inArray: true, col, val };
    },
    and: (...parts: unknown[]) => ({ __and: true, parts }),
  };
});

type Captured = {
  setArg: Record<string, unknown> | null;
  whereArg: unknown;
};

function mockDb(runIds: Array<{ id: string }>): {
  db: unknown;
  captured: Captured;
} {
  const captured: Captured = { setArg: null, whereArg: undefined };
  const returningRows = runIds.map((run) => ({
    ...run,
    projectId: "project-1",
    companyId: null,
    agentConversationId: null,
  }));

  const db: Record<string, unknown> = {
    select() {
      return {
        from: () => ({
          // Both the locked CAS read and the shared outbox check see the same Run.
          where: () =>
            Object.assign(Promise.resolve(returningRows), {
              for: async () => returningRows,
            }),
        }),
      };
    },
    update() {
      // Capture the FIRST update only — the run's terminal write, which is what
      // these tests assert. `crashRunningRun` also releases any stranded
      // branch-sync claim in the SAME tx (ADR-141), and one shared capture slot
      // would otherwise report that later write in its place.
      const isFirst = captured.setArg === null;

      return {
        set(arg: Record<string, unknown>) {
          if (isFirst) captured.setArg = arg;

          return {
            where(arg2: unknown) {
              if (isFirst) captured.whereArg = arg2;

              return {
                async returning() {
                  return returningRows;
                },
              };
            },
          };
        },
      };
    },
    insert() {
      return { values: async () => undefined };
    },
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
      fn(db),
  };

  return { db, captured };
}

let crashRunningRun: typeof import("@/lib/runs/state-transitions").crashRunningRun;

beforeEach(async () => {
  predicateCalls.eq.length = 0;
  predicateCalls.inArray.length = 0;
  ({ crashRunningRun } = await import("@/lib/runs/state-transitions"));
});

describe("crashRunningRun — Running → Crashed CAS", () => {
  it("CAS win: returns {ok:true} when the row was Running", async () => {
    const { db, captured } = mockDb([{ id: "run-1" }]);

    const r = await crashRunningRun("run-1", "agent-session-gone", {
      db: db as never,
    });

    expect(r).toEqual({ ok: true });

    // .set payload: terminal Crashed, clears step pointer + resume stamp.
    expect(captured.setArg?.status).toBe("Crashed");
    expect(captured.setArg?.currentStepId).toBeNull();
    expect(captured.setArg?.resumeStartedAt).toBeNull();
    expect(captured.setArg?.endedAt).toBeInstanceOf(Date);
  });

  it("CAS miss: returns {ok:false, reason:'status-guard-mismatch'} when not Running", async () => {
    const { db } = mockDb([]);

    const r = await crashRunningRun("run-2", "worktree-gone", {
      db: db as never,
    });

    expect(r).toEqual({ ok: false, reason: "status-guard-mismatch" });
  });

  it("WHERE guards on id and status IN ['Running'] by default", async () => {
    const { db } = mockDb([{ id: "run-3" }]);

    await crashRunningRun("run-3", "cli-not-retry-safe", { db: db as never });

    const onId = predicateCalls.eq.find(
      (c) => (c.col as { name?: string })?.name === "id",
    );
    // The status guard is an IN-list so reconcile can crash an orphan in the
    // status it classified it in; with no fromStatuses it is exactly the
    // original single-status guard.
    const onStatus = predicateCalls.inArray.find(
      (c) => (c.col as { name?: string })?.name === "status",
    );

    expect(onId?.val).toBe("run-3");
    expect(onStatus?.val).toEqual(["Running"]);
  });

  it("fromStatuses widens the status guard to exactly the statuses given", async () => {
    // A paused/reviewing orphan of a dead coordinator: reconcile passes the
    // status it observed, so a run that moved since classification loses the
    // CAS instead of being clobbered.
    const { db } = mockDb([{ id: "run-3b" }]);

    await crashRunningRun("run-3b", "orphaned-child", {
      db: db as never,
      fromStatuses: ["NeedsInputIdle", "Review"],
    });

    const onStatus = predicateCalls.inArray.find(
      (c) => (c.col as { name?: string })?.name === "status",
    );

    expect(onStatus?.val).toEqual(["NeedsInputIdle", "Review"]);
  });

  it("does not call set with a Running status guard value as the update target", async () => {
    // Sanity: the status SET target is Crashed, never Running — the only
    // 'Running' reference is the WHERE guard.
    const { db, captured } = mockDb([{ id: "run-4" }]);

    await crashRunningRun("run-4", "agent-session-gone", { db: db as never });

    expect(captured.setArg?.status).not.toBe("Running");
  });

  it("accepts every CrashReason variant", async () => {
    const reasons = [
      "worktree-gone",
      "agent-session-gone",
      "cli-not-retry-safe",
    ] as const;

    for (const reason of reasons) {
      const { db } = mockDb([{ id: "run-x" }]);
      const r = await crashRunningRun("run-x", reason, { db: db as never });

      expect(r).toEqual({ ok: true });
    }
  });
});
