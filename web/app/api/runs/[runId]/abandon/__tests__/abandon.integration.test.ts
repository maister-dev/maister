// M11b Phase 3.5 (RED → GREEN): the run-abandon route (added in M11b per
// Phase 0.10 — there was no abandon route before). A HumanWorking run abandon
// runs releaseHumanWorking first, then the standard abandon transition, then
// promoteNextPending to free the slot for a queued Pending run.
// Owns matrix row: abandon-humanworking-frees-slot.

import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as schemaModule from "@/lib/db/schema";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { executionCommands } from "@/lib/db/schema";
import {
  getAssignmentById,
  isAdmissible,
  mintAssignment,
} from "@/lib/execution-host/assignments";
import { insertCommand } from "@/lib/execution-host/commands";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { holdDatabaseWrite } from "@/test-support/fault-barriers";
import { poll } from "@/test-support/durable-workers-ledger";

const schema = schemaModule as unknown as Record<string, any>;
const { flows, projectMembers, projects, runs, tasks, users } = schema;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

const sessionRef: { value: unknown } = { value: null };

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => sessionRef.value),
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

// runFlow is invoked by promoteNextPending when a slot frees; mock it.
const runFlowSpy = vi.fn(async (_id: string, _opts?: unknown) => undefined);

// Arms runFlow to reject. The rejected promise is built HERE and deliberately
// never routed through `runFlowSpy`'s return value: tinyspy attaches its own
// settled-result handler to every promise a spy returns, which would mark the
// rejection handled and make an unguarded fire-and-forget dispatch look safe.
const runFlowRejection: { error: Error | null } = { error: null };

vi.mock("@/lib/flows/runner", () => ({
  runFlow: (id: string, opts?: unknown) => {
    const recorded = runFlowSpy(id, opts);

    return runFlowRejection.error
      ? Promise.reject(runFlowRejection.error)
      : recorded;
  },
}));

// The route dynamically imports getChildRuns immediately BEFORE the cascade, so
// it is the exact seam for injecting a concurrent transition into the window
// between the route's single status SELECT and the irreversible cascade.
const childRunsHook: { before?: () => Promise<void> } = {};

vi.mock("@/lib/queries/run", async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();

  return {
    ...actual,
    getChildRuns: async (...args: unknown[]) => {
      await childRunsHook.before?.();

      return actual.getChildRuns(...args);
    },
  };
});

let abandonPOST: typeof import("../route").POST;

let projectId: string;
let ownerId: string;
let executorId: string;
let flowId: string;

async function seedRun(status: string): Promise<string> {
  const taskId = randomUUID();
  const runId = randomUUID();

  await db.insert(tasks).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: "t",
    prompt: "p",
    flowId,
    status: "InFlight",
  });
  await db.insert(runs).values({
    id: runId,
    taskId,
    projectId,
    flowId,
    runnerId: executorId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(executorId),
    status,
    currentStepId: "review",
    flowVersion: "v1.0.0",
    startedAt: new Date(),
  });

  return runId;
}

function req(runId: string): NextRequest {
  return new NextRequest(
    new Request(`http://localhost/api/runs/${runId}/abandon`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    }),
  );
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "abandon_test",
  });
  db = testDatabase.db;

  projectId = randomUUID();
  ownerId = randomUUID();
  executorId = randomUUID();
  flowId = randomUUID();

  await db.insert(users).values({
    id: ownerId,
    email: "owner@maister.local",
    role: "member",
    accountStatus: "active",
    passwordHash: "x",
  });
  await db.insert(projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug: "abandon-app",
    name: "Abandon App",
    repoPath: "/repos/abandon-app",
    maisterYamlPath: "/repos/abandon-app/maister.yaml",
  });
  await db.insert(projectMembers).values({
    id: randomUUID(),
    projectId,
    userId: ownerId,
    role: "member",
  });
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await db.insert(flows).values({
    id: flowId,
    projectId,
    flowRefId: "bugfix",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/cache/flow",
    manifest: {
      schemaVersion: 1,
      name: "Bugfix",
      nodes: [
        {
          id: "run",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "done" },
        },
      ],
    },
    schemaVersion: 1,
  });

  ({ POST: abandonPOST } = await import("../route"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  // Command evidence protects its run from deletion (D6): discharge it
  // explicitly instead of relying on the FK cascade.
  await db.delete(executionCommands);
  await db.delete(runs);
  await db.delete(tasks);
  runFlowSpy.mockReset();
  runFlowSpy.mockResolvedValue(undefined);
  runFlowRejection.error = null;
  childRunsHook.before = undefined;
  sessionRef.value = { user: { id: ownerId, role: "member" } };
});

describe("POST /api/runs/{runId}/abandon", () => {
  it("abandons a resumed Flow during runtime object upload admission", async () => {
    const runId = await seedRun("Running");
    const host = await seedLocalHost(db);
    const owner: Db = testDatabase.db;
    const objectId = randomUUID();
    const assignment = await owner.transaction((tx) =>
      mintAssignment(tx, { runId, hostId: host.id, reason: "legacy_backfill" }),
    );
    const barrier = await holdDatabaseWrite({
      pool: testDatabase.pool,
      table: "execution_commands",
      matches: { run_id: runId, kind: "runtime_object.upload" },
      caseId: "abandon-command-admission",
    });
    const admission = insertCommand(owner, {
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      hostId: host.id,
      kind: "runtime_object.upload",
      targetSessionId: objectId,
      payload: {
        objectId,
        generation: 1,
        sizeBytes: 1,
        sha256: "a".repeat(64),
      },
      maxAttempts: 3,
    });

    try {
      const pid = await Promise.race([
        barrier.awaitReached(5000),
        admission.then(() => {
          throw new Error("Command missed admission barrier");
        }),
      ]);
      const abandon = abandonPOST(req(runId), {
        params: Promise.resolve({ runId }),
      });

      // The addressed-stop trigger holds the assignment FOR SHARE. Resume
      // the command's FK checks only once abandon is waiting to release it.
      try {
        await poll(
          async () => {
            const blocked = await testDatabase.pool.query<{ pid: number }>(
              `SELECT pid FROM pg_stat_activity WHERE datname=current_database()
             AND $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%execution_assignments%'`,
              [pid],
            );

            return blocked.rows[0]?.pid;
          },
          5000,
          "abandon blocked on admission",
          20,
        );
      } finally {
        await barrier.release();
      }
      const [response, command] = await Promise.all([abandon, admission]);

      expect(response.status, await response.text()).toBe(200);
      const [run] = await owner
        .select()
        .from(schemaModule.runs)
        .where(eq(schemaModule.runs.id, runId));
      const released = await getAssignmentById(
        owner,
        command.executionAssignmentId,
      );

      expect(run.status).toBe("Abandoned");
      if (!released) throw new Error("Upload lost its execution assignment");
      expect(released.state).toBe("released");
      expect(isAdmissible(command.kind, released.state)).toBe(false);
    } finally {
      await barrier.close();
    }
  });

  it("abandon-humanworking-frees-slot: HumanWorking → Abandoned, queued Pending promoted", async () => {
    const runId = await seedRun("HumanWorking");
    const pendingId = await seedRun("Pending");

    const res = await abandonPOST(req(runId), {
      params: Promise.resolve({ runId }),
    });

    expect(res.status).toBe(200);

    const row = (await db.select().from(runs).where(eq(runs.id, runId)))[0];

    expect(row.status).toBe("Abandoned");
    expect(row.endedAt).not.toBeNull();

    // promoteNextPending freed the slot → the Pending run was driven.
    expect(runFlowSpy).toHaveBeenCalledWith(pendingId, expect.anything());
  }, 60_000);

  // The promoted dispatch is fire-and-forget, so nothing awaits it and the
  // route's own try/catch below cannot see it fail. `runFlow` rejects for
  // ordinary reasons — the promoted run's task row deleted under it, a
  // PRECONDITION, a transport blip — and an unattended rejection escapes as a
  // process-level unhandled rejection that in a Next.js server can take the
  // process down. Abandoning must stay a 200 regardless.
  it("catches a rejecting promoted runFlow instead of leaking an unhandled rejection", async () => {
    const runId = await seedRun("HumanWorking");

    await seedRun("Pending");

    runFlowRejection.error = new Error("task not found for promoted run");

    const unhandled: unknown[] = [];
    const capture = (reason: unknown) => {
      unhandled.push(reason);
    };

    process.on("unhandledRejection", capture);

    try {
      const res = await abandonPOST(req(runId), {
        params: Promise.resolve({ runId }),
      });

      expect(res.status).toBe(200);
      // WHICH row wins the promote is not this case's subject — only that a
      // dispatch fired, so the rejection below is actually reached.
      expect(runFlowSpy).toHaveBeenCalled();

      // Let the discarded dispatch settle and give Node a turn to deliver
      // `unhandledRejection` for it if nothing attached a handler.
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", capture);
    }
  }, 60_000);

  it("abandons a NeedsInput run", async () => {
    const runId = await seedRun("NeedsInput");

    const res = await abandonPOST(req(runId), {
      params: Promise.resolve({ runId }),
    });

    expect(res.status).toBe(200);
    const row = (await db.select().from(runs).where(eq(runs.id, runId)))[0];

    expect(row.status).toBe("Abandoned");
  }, 60_000);

  it("409 on an already-terminal run", async () => {
    const runId = await seedRun("Done");

    const res = await abandonPOST(req(runId), {
      params: Promise.resolve({ runId }),
    });

    expect(res.status).toBe(409);
  }, 60_000);

  it("a REFUSED abandon of a terminal orchestrator leaves its descendants alone", async () => {
    // The orchestrator cascade (T7.4) used to run BEFORE any abandonability
    // check — the only guard was `markAbandoned`'s CAS, which fires after it. So
    // abandoning an already-terminal orchestrator destroyed its whole sub-tree
    // and THEN returned 409: a rejected request with an irreversible side
    // effect, and no way for the operator to learn the children were killed.
    // Deterministic, not a race: the existing terminal-run case above has no
    // children, so it never reaches the cascade.
    const parentId = await seedRun("Done");
    const [parent] = await db.select().from(runs).where(eq(runs.id, parentId));
    const childId = randomUUID();

    await db.insert(runs).values({
      id: childId,
      taskId: parent.taskId,
      projectId,
      flowId,
      parentRunId: parentId,
      rootRunId: parentId,
      runnerId: executorId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(executorId),
      status: "Running",
      currentStepId: "implement",
      flowVersion: "v1.0.0",
      startedAt: new Date(),
    });

    const res = await abandonPOST(req(parentId), {
      params: Promise.resolve({ runId: parentId }),
    });

    expect(res.status).toBe(409);

    const [child] = await db.select().from(runs).where(eq(runs.id, childId));

    // The refusal must not have touched the sub-tree.
    expect(child.status).toBe("Running");
  }, 60_000);

  it("a run that becomes unabandonable AFTER the status read still does not cascade", async () => {
    // The guard added above reads the status selected once at the top of the
    // route, and between that read and the cascade sit requireProjectAction,
    // ensureUserActor, getChildRuns and two dynamic imports — a multi-await
    // window, not a single statement. A transition landing in it left the old
    // code cascading the sub-tree and then returning 409, the same destructive
    // refusal the pre-check was added to stop.
    const parentId = await seedRun("Running");
    const [parent] = await db.select().from(runs).where(eq(runs.id, parentId));
    const childId = randomUUID();

    await db.insert(runs).values({
      id: childId,
      taskId: parent.taskId,
      projectId,
      flowId,
      parentRunId: parentId,
      rootRunId: parentId,
      runnerId: executorId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(executorId),
      status: "Running",
      currentStepId: "implement",
      flowVersion: "v1.0.0",
      startedAt: new Date(),
    });

    // The concurrent transition: the run completes while the request is in
    // flight, leaving ABANDONABLE_STATUSES after the route already read it.
    childRunsHook.before = async () => {
      await db
        .update(runs)
        .set({ status: "Done" })
        .where(eq(runs.id, parentId));
    };

    const res = await abandonPOST(req(parentId), {
      params: Promise.resolve({ runId: parentId }),
    });

    expect(res.status).toBe(409);

    const [child] = await db.select().from(runs).where(eq(runs.id, childId));

    expect(child.status).toBe("Running");
  }, 60_000);

  it("401 when unauthenticated", async () => {
    const runId = await seedRun("NeedsInput");

    sessionRef.value = null;
    const res = await abandonPOST(req(runId), {
      params: Promise.resolve({ runId }),
    });

    expect(res.status).toBe(401);
  }, 60_000);

  it("404 when the run does not exist", async () => {
    const res = await abandonPOST(req("ghost"), {
      params: Promise.resolve({ runId: "ghost" }),
    });

    expect(res.status).toBe(404);
  }, 60_000);
});
