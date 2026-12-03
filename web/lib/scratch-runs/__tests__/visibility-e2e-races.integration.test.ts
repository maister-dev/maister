import type { LoggerOptions } from "pino";
import type { Db } from "@/lib/execution-host/db";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  projectMembers,
  runs,
  scratchRuns,
  tasks,
  users,
  workspaces,
} from "@/lib/db/schema";
import { getAdminExecutionHostStatus } from "@/lib/execution-host/admin-status";
import { runWorkspaceGcSweep } from "@/lib/gc/workspace-gc";
import { runReconcileSweep } from "@/lib/reconcile";
import { runPass2 } from "@/lib/runs/keepalive-sweeper";
import { assertScratchCapacityAvailable } from "@/lib/scheduler";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import {
  linkScratchRunToTask,
  updateScratchRunVisibility,
} from "@/lib/scratch-runs/visibility-service";
import {
  seedProject,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { startMainPostgresTestDb } from "@/test-support/pg-container";

const trace = vi.hoisted(() => ({ userId: "", lines: [] as string[] }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: trace.userId } }),
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/execution-host/platform-status", () => ({
  getPlatformStatus: async () => ({
    kind: "unavailable",
    reason: "supervisor_down",
    message: "offline",
    sessions: [],
  }),
}));
vi.mock("pino", async (load) => {
  const original = await load<typeof import("pino")>();
  const pino = original.default;
  const capture = (options: LoggerOptions = {}) =>
    pino(
      { ...options, level: "debug" },
      { write: (line: string) => trace.lines.push(line) },
    );

  return { ...original, default: Object.assign(capture, pino) };
});

const authorId = randomUUID();
const adminId = randomUUID();
const taskId = randomUUID();
const canary = "CANARY_SECRET_9917";

let database: StartedPostgresTestDb;
let db: Db;
let projectId: string;
let scratchGet: typeof import("@/app/api/scratch-runs/[runId]/route").GET;
let adminStop: typeof import("@/app/api/admin/execution-host/slots/[runId]/stop/route").POST;
let graphGet: typeof import("@/app/api/runs/[runId]/graph/route").GET;
let graphStatusGet: typeof import("@/app/api/runs/[runId]/graph-status/route").GET;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "scratch_visibility_e2e",
  });
  db = database.db;
  projectId = await seedProject(database.db);
  await db.insert(users).values([
    {
      id: authorId,
      email: `author-${authorId}@test.local`,
      role: "member",
      accountStatus: "active",
    },
    {
      id: adminId,
      email: `admin-${adminId}@test.local`,
      role: "admin",
      accountStatus: "active",
    },
  ]);
  await db
    .insert(projectMembers)
    .values({ projectId, userId: authorId, role: "member" });
  await db.insert(tasks).values({
    id: taskId,
    projectId,
    number: 1,
    title: "Destination",
    prompt: "Review",
  });

  ({ GET: scratchGet } = await import("@/app/api/scratch-runs/[runId]/route"));
  ({ POST: adminStop } =
    await import("@/app/api/admin/execution-host/slots/[runId]/stop/route"));
  ({ GET: graphGet } = await import("@/app/api/runs/[runId]/graph/route"));
  ({ GET: graphStatusGet } =
    await import("@/app/api/runs/[runId]/graph-status/route"));
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

it.each(["link", "hide"] as const)(
  "serializes visibility and linking with %s first",
  async (winner) => {
    const { runId } = await seedScratchRun(database.db, {
      projectId,
      createdByUserId: authorId,
      visibility: "project",
      status: "Done",
      dialogStatus: "Done",
    });
    const linked = { runId, viewerUserId: authorId, taskId };
    const hidden = {
      runId,
      viewerUserId: authorId,
      visibility: "private" as const,
    };
    let loser: Promise<PromiseSettledResult<unknown>> | undefined;

    try {
      await db.transaction(async (tx) => {
        await lockScratchRunRows(tx, runId);
        const [holder] = (
          await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)
        ).rows;

        if (winner === "link")
          await linkScratchRunToTask({ ...linked, db: tx });
        else await updateScratchRunVisibility({ ...hidden, db: tx });

        const waiting =
          winner === "link"
            ? updateScratchRunVisibility({ ...hidden, db })
            : linkScratchRunToTask({ ...linked, db });

        loser = waiting.then(
          (value) => ({ status: "fulfilled", value }),
          (reason: unknown) => ({ status: "rejected", reason }),
        );

        await expect
          .poll(
            async () => {
              const [row] = (
                await database.pool.query<{ blocked: boolean }>(
                  "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%FOR NO KEY UPDATE%') AS blocked",
                  [holder.pid],
                )
              ).rows;

              return row.blocked;
            },
            { timeout: 10_000 },
          )
          .toBe(true);
      });
    } finally {
      // Drain the other connection after the holder commits or rolls back.
      await loser;
    }

    if (winner === "link")
      expect(await loser).toMatchObject({
        status: "rejected",
        reason: {
          code: "CONFLICT",
          details: { reason: "scratch_linked_to_task" },
        },
      });
    else
      expect(await loser).toMatchObject({
        status: "rejected",
        reason: {
          code: "CONFLICT",
          details: { reason: "scratch_share_confirmation_required" },
        },
      });

    const [stored] = await db
      .select({
        visibility: scratchRuns.visibility,
        linkedTaskId: scratchRuns.linkedTaskId,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));

    expect(stored).toEqual(
      winner === "link"
        ? { visibility: "project", linkedTaskId: taskId }
        : { visibility: "private", linkedTaskId: null },
    );
  },
);

it("omits private content from operational telemetry, stop, denial, and structured logs", async () => {
  trace.lines.length = 0;
  const { runId } = await seedScratchRun(database.db, {
    projectId,
    createdByUserId: authorId,
    visibility: "private",
    status: "Pending",
    dialogStatus: "Starting",
    name: canary,
    initialPrompt: canary,
  });

  trace.userId = adminId;
  const url = `http://localhost/api/scratch-runs/${runId}`;
  const context = { params: Promise.resolve({ runId }) };
  const telemetry = await getAdminExecutionHostStatus({
    db,
    viewerUserId: adminId,
  });
  const slots = telemetry.activeSlots;

  expect(
    Array.isArray(slots) && slots.find((slot) => slot.runId === runId),
  ).toMatchObject({
    type: "private_scratch",
    title: null,
    href: null,
    canOpen: false,
  });

  const hidden = await scratchGet(new Request(url), context);
  const hiddenBody: unknown = await hidden.json();

  expect(hidden.status).toBe(404);
  expect(hiddenBody).toMatchObject({
    code: "PRECONDITION",
    details: { reason: "run_unavailable" },
  });

  for (const [path, read] of [
    ["graph", graphGet],
    ["graph-status", graphStatusGet],
  ] as const) {
    const denied = await read(
      new Request(`http://localhost/api/runs/${runId}/${path}`),
      context,
    );

    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual(hiddenBody);
  }

  const stopped = await adminStop(
    new Request(
      `http://localhost/api/admin/execution-host/slots/${runId}/stop`,
      { method: "POST", headers: { origin: "http://localhost" } },
    ),
    context,
  );
  const stopBody: unknown = await stopped.json();

  expect(stopped.status).toBe(200);
  expect(stopBody).toEqual({
    ok: true,
    runId,
    runStatus: "Abandoned",
    supervisorStopped: false,
  });
  expect(trace.lines.map((line) => JSON.parse(line) as unknown)).toContainEqual(
    expect.objectContaining({
      msg: "admin.operational_stop",
      runId,
      adminUserId: adminId,
      visibility: "private",
    }),
  );
  expect(
    JSON.stringify([slots, hiddenBody, stopBody, trace.lines]),
  ).not.toContain(canary);
});

it("applies the capacity cap, reconciliation, keepalive, and workspace GC to both visibilities", async () => {
  const cases: ScratchVisibility[] = ["private", "project"];
  const activeIds: string[] = [];
  const parkedIds: string[] = [];
  const workspaceIds: string[] = [];
  const old = new Date("2020-01-01T00:00:00Z");

  for (const visibility of cases) {
    const active = await seedScratchRun(database.db, {
      projectId,
      createdByUserId: authorId,
      visibility,
      status: "Running",
      dialogStatus: "Running",
      worktreePath: `/unallocated/${visibility}-scratch-worktree`,
    });
    const parked = await seedScratchRun(database.db, {
      projectId,
      createdByUserId: authorId,
      visibility,
      status: "NeedsInputIdle",
      dialogStatus: "NeedsInput",
      worktreePath: `/unallocated/${visibility}-parked-worktree`,
    });

    if (!parked.workspaceId)
      throw new Error("Parked scratch fixture must have a workspace");
    activeIds.push(active.runId);
    parkedIds.push(parked.runId);
    workspaceIds.push(parked.workspaceId);
  }

  vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "2");
  try {
    await expect(assertScratchCapacityAvailable({ db })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("liveCount=2, cap=2"),
    });
  } finally {
    vi.unstubAllEnvs();
  }

  await db
    .update(runs)
    .set({ startedAt: old })
    .where(inArray(runs.id, activeIds));
  const { hosts } = await fakeExecutionHosts(db);

  await runReconcileSweep({
    db,
    executionHosts: hosts,
    listWorktrees: async () => [],
  });
  const reconciled = await db
    .select({ status: runs.status })
    .from(runs)
    .where(inArray(runs.id, activeIds));

  expect(reconciled).toEqual([{ status: "Crashed" }, { status: "Crashed" }]);

  await db
    .update(runs)
    .set({ checkpointAt: old })
    .where(inArray(runs.id, parkedIds));
  expect(await runPass2(db)).toBe(2);
  const parked = await db
    .select({ status: scratchRuns.dialogStatus })
    .from(scratchRuns)
    .where(inArray(scratchRuns.runId, parkedIds));

  expect(parked).toEqual([{ status: "Abandoned" }, { status: "Abandoned" }]);
  await db
    .update(workspaces)
    .set({ scheduledRemovalAt: old })
    .where(inArray(workspaces.id, workspaceIds));
  await runWorkspaceGcSweep({ db, deleteRunCheckpointRefs: async () => 0 });
  const removed = await db
    .select({ removedAt: workspaces.removedAt })
    .from(workspaces)
    .where(inArray(workspaces.id, workspaceIds));

  expect(removed).toEqual([
    { removedAt: expect.any(Date) },
    { removedAt: expect.any(Date) },
  ]);
});
