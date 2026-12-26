// ADR-121 (INV-1 / C1): the agent idle-resume cap-gate shared by the hook_trip
// (claimAndResumeAgentRun) and budget-raise (scheduleBudgetBreachResume) wakes.
// Before this fix both flipped a checkpointed NeedsInputIdle agent run straight to
// Running with NO cap check, so a burst of hook approvals / budget raises could
// push the agent pool past its cap (the same D2 over-cap class T14 closed on the
// permission path). Real-PG so the advisory lock + count-then-flip serialize.

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import * as permissionResume from "@/lib/agents/permission-resume";
import { startAgentSession } from "@/lib/agents/launch";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { claimAgentResumeSlot, respondToHitl } from "@/lib/services/hitl";
import { claimAgentIdleSlotInTx } from "@/lib/services/hitl/resume-slots";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  getLatestAssignment,
  mintAssignment,
  releaseAssignmentForRun,
} from "@/lib/execution-host/assignments";
import type { Db } from "@/lib/execution-host/db";
import * as capacity from "@/lib/execution-host/host-capacity";
import { resetResolverForTests, resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import { seedRetainedOutboundOwner } from "@/test-support/retained-outbound-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const { runs } = schema;

// Keep the claimed assignment live while the second admission competes for its slot.
vi.mock("@/lib/agents/launch", () => ({
  startAgentSession: vi.fn(async () => {}),
}));

let container: StartedPostgresTestDb["container"];
let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: Db;
let hosts: Awaited<ReturnType<typeof fakeExecutionHosts>>["hosts"];

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_agent_resume_cap_test",
  });
  container = testDatabase.container;

  pool = testDatabase.pool;
  db = testDatabase.db;
  // Engage the real pg_advisory_xact_lock (only active for a postgres DB_URL).
  process.env.DB_URL = container.getConnectionUri();
  // ADR-166: the idle wake mints its driver generation on the local host.
  hosts = (await fakeExecutionHosts(db)).hosts;
}, 180_000);

afterAll(async () => {
  delete process.env.DB_URL;
  await testDatabase?.stop();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  await pool.query(`DELETE FROM "hitl_requests"`);
  await pool.query(`DELETE FROM "runs"`);
  await pool.query(`DELETE FROM "projects"`);
});

async function seedProject(): Promise<string> {
  const projectId = randomUUID();
  const slug = `arc-${projectId.slice(0, 8)}`;

  await db.insert(schema.projects).values({
    id: projectId,
    slug,
    name: `ARC ${slug}`,
    repoPath: `/tmp/${slug}`,
    taskKey: `P${projectId.slice(0, 8)}`.toUpperCase(),
  });

  return projectId;
}

async function seedAgentRun(
  projectId: string,
  status: schema.Run["status"],
  opts: { resumeRequestedAt?: Date | null } = {},
): Promise<string> {
  const runId = randomUUID();

  await db.insert(schema.runs).values({
    id: runId,
    projectId,
    runKind: "agent",
    status,
    flowVersion: "v1",
    flowRevision: "manual",
    startedAt: new Date(),
    resumeRequestedAt: opts.resumeRequestedAt ?? null,
  });

  return runId;
}

async function rowOf(runId: string): Promise<{
  status: string;
  resumeRequestedAt: Date | null;
  executionAssignmentId: string | null;
}> {
  const rows = await db
    .select({
      status: runs.status,
      resumeRequestedAt: runs.resumeRequestedAt,
      executionAssignmentId: runs.executionAssignmentId,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  return rows[0];
}

async function assignmentsOf(runId: string) {
  return db
    .select({
      id: schema.executionAssignments.id,
      epoch: schema.executionAssignments.epoch,
      state: schema.executionAssignments.state,
      placementReason: schema.executionAssignments.placementReason,
    })
    .from(schema.executionAssignments)
    .where(eq(schema.executionAssignments.runId, runId));
}

function loseLeaseBefore(
  hostId: string,
  check: "readHostCapacityWaitReason" | "reserveRunHostCapacity",
): void {
  const original = capacity[check];
  vi.spyOn(capacity, check).mockImplementationOnce(async (tx: Db, id: string) => {
    await pool.query(
      "UPDATE execution_host_delivery SET closed_at=now() WHERE host_id=$1",
      [hostId],
    );
    return original(tx, id);
  });
}

describe("claimAgentResumeSlot — agent idle-resume cap-gate (INV-1)", () => {
  it("lets checkpoint ingest finish updating its host while an idle permission wake waits on the Run", async () => {
    const runId = await seedAgentRun(await seedProject(), "NeedsInputIdle");
    const { hostId } = await seedRetainedOutboundOwner(testDatabase.db, runId);

    resetResolverForTests();
    const placementHost = await resolveRunPlacementHost(db, runId, {
      transport: hosts.transport,
    });
    const ingest = await pool.connect();

    try {
      await ingest.query("BEGIN");
      // A batch locks the Run for event sequencing, then updates host liveness.
      const { rows: [owner] } = await ingest.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid FROM runs WHERE id = $1 FOR NO KEY UPDATE",
        [runId],
      );
      const wake = db.transaction(async (tx) => {
        await takeSchedulerLock(tx);

        return claimAgentIdleSlotInTx(tx, { runId, placementHost });
      });

      try {
        await expect.poll(async () => {
          const { rows: [result] } = await pool.query<{ blocked: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
              WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked`,
            [owner.pid],
          );

          return result.blocked;
        }).toBe(true);
        // Observe the competing lock without relying on PostgreSQL's choice
        // of deadlock victim.
        const { rows } = await ingest.query<{ id: string }>(
          "SELECT id FROM execution_hosts WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED",
          [hostId],
        );

        expect(rows).toEqual([{ id: hostId }]);
      } finally {
        await ingest.query("ROLLBACK");
        await expect(wake).resolves.toMatchObject({ outcome: "claimed" });
      }
    } finally {
      ingest.release();
    }
  });

  it("claims the parked Agent on the original enrolled supervisor", async () => {
    const runId = await seedAgentRun(await seedProject(), "NeedsInputIdle");
    const { hostId } = await seedRetainedOutboundOwner(testDatabase.db, runId);
    resetResolverForTests();
    const unavailable = async (): Promise<never> => { throw new Error("Direct supervisor stopped"); };

    await expect(claimAgentResumeSlot(db, runId, { ...hosts, transport: { ...hosts.transport, health: unavailable } }))
      .resolves.toMatchObject({ outcome: "claimed" });
    expect(await getLatestAssignment(testDatabase.db, runId)).toMatchObject({ executionHostId: hostId, epoch: 2 });
  });

  it("NeedsInputIdle at cap → DEFERS (queued): stamps resume_requested_at, stays idle (no bypass)", async () => {
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "1";
    const projectId = await seedProject();

    await seedAgentRun(projectId, "Running"); // fills the agent pool (cap 1)
    const idle = await seedAgentRun(projectId, "NeedsInputIdle");

    const claim = await claimAgentResumeSlot(db, idle);

    expect(claim).toEqual({ outcome: "queued" });
    const row = await rowOf(idle);

    expect(row.status).toBe("NeedsInputIdle"); // NOT flipped to Running (cap honored)
    expect(row.resumeRequestedAt).not.toBeNull(); // deferred to the C3 gate, not dropped
    // A deferred wake mints nothing — the admission gate's claim does.
    expect(await assignmentsOf(idle)).toHaveLength(0);
  });

  it("NeedsInputIdle with a free slot → CLAIMS: flips to Running, clears resume_requested_at", async () => {
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "2";
    const projectId = await seedProject();

    await seedAgentRun(projectId, "Running"); // 1 live, cap 2 → 1 free slot
    // A run previously deferred at cap carries resume_requested_at; the gate clears it.
    const idle = await seedAgentRun(projectId, "NeedsInputIdle", {
      resumeRequestedAt: new Date(),
    });

    const claim = await claimAgentResumeSlot(db, idle);

    expect(claim.outcome).toBe("claimed");
    const row = await rowOf(idle);

    expect(row.status).toBe("Running");
    expect(row.resumeRequestedAt).toBeNull();
    // ADR-166 D3: the idle wake minted a `resume` generation INSIDE the claim
    // and hands its id to the driver, which binds to that row.
    const [minted] = await assignmentsOf(idle);

    expect(minted).toMatchObject({
      epoch: 1,
      state: "active",
      placementReason: "resume",
    });
    expect(row.executionAssignmentId).toBe(minted.id);
    expect(claim).toEqual({ outcome: "claimed", assignmentId: minted.id });
  });

  it("NeedsInput (slot still held) → CLAIMS directly regardless of cap (flip is slot-neutral)", async () => {
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "1";
    const projectId = await seedProject();

    // A NeedsInput run already counts toward the cap; flipping it to Running does
    // not reclaim a freed slot, so no cap gate applies even at cap.
    const awaiting = await seedAgentRun(projectId, "NeedsInput");

    const claim = await claimAgentResumeSlot(db, awaiting);

    // A NeedsInput run kept its generation: no mint, the (absent here) active
    // pointer is what the driver binds.
    expect(claim).toEqual({ outcome: "claimed", assignmentId: null });
    expect((await rowOf(awaiting)).status).toBe("Running");
    expect(await assignmentsOf(awaiting)).toHaveLength(0);
  });

  it("already-advanced run → noop (idempotent; a same-payload retry never double-spawns)", async () => {
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "3";
    const projectId = await seedProject();
    const done = await seedAgentRun(projectId, "Done");

    expect(await claimAgentResumeSlot(db, done)).toEqual({ outcome: "noop" });
    expect((await rowOf(done)).status).toBe("Done");
  });
});

// D-M4 (ADR-182): `resume_requested_at` is the C3 gate's FIFO key. Every writer
// coalesces it, so a run that re-enters the deferral keeps its place — the
// continuation worker re-selects a parked run on every pass, and an operator
// may answer again while the pool is still full.
describe("the C3 FIFO key is kept across repeated deferrals (D-M4)", () => {
  async function parkedWithPermission(
    projectId: string,
    requestedAt: Date,
  ): Promise<{ runId: string; hitlId: string }> {
    const runId = await seedAgentRun(projectId, "NeedsInputIdle", {
      resumeRequestedAt: requestedAt,
    });
    const hitlId = randomUUID();

    await db.insert(schema.hitlRequests).values({
      id: hitlId,
      runId,
      stepId: "agent",
      kind: "permission",
      prompt: "allow the tool?",
      schema: {
        requestId: `req-${hitlId}`,
        supervisorSessionId: `sess-${hitlId}`,
        options: [{ optionId: "allow" }, { optionId: "deny" }],
      },
    });

    return { runId, hitlId };
  }

  it("keeps both parked runs' keys through three worker passes and a repeated answer at cap", async () => {
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "1";
    const projectId = await seedProject();

    await seedAgentRun(projectId, "Running"); // fills the pool
    const first = await parkedWithPermission(
      projectId,
      new Date("2026-09-26T10:00:00.000Z"),
    );
    const second = await parkedWithPermission(
      projectId,
      new Date("2026-09-26T10:05:00.000Z"),
    );
    const keys = async () => [
      (await rowOf(first.runId)).resumeRequestedAt?.toISOString(),
      (await rowOf(second.runId)).resumeRequestedAt?.toISOString(),
    ];
    const before = await keys();

    // The continuation worker's re-selection (`claimAgentResumeSlot`).
    for (let pass = 0; pass < 3; pass += 1) {
      expect(await claimAgentResumeSlot(db, second.runId)).toEqual({
        outcome: "queued",
      });
      expect(await claimAgentResumeSlot(db, first.runId)).toEqual({
        outcome: "queued",
      });
    }
    expect(await keys()).toEqual(before);

    // A repeated operator answer at cap (`runAgentIdleResume`'s deferral).
    const actor = {
      kind: "user" as const,
      userId: "fifo-operator",
      label: "Operator",
      preauthorizedProjectId: projectId,
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await respondToHitl(
        {
          runId: second.runId,
          hitlRequestId: second.hitlId,
          body: { optionId: "allow" },
        },
        actor,
        { db, executionHosts: hosts },
      );

      expect(response.status).toBe(202);
    }
    expect(await keys()).toEqual(before);
    expect((await rowOf(second.runId)).status).toBe("NeedsInputIdle");
  });

  it("M-2 / P2-H11: preserves checkpointAt and does not burn an assignment epoch when host capacity refuses resume", async () => {
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "5";
    const projectId = await seedProject();
    const parkedRunId = await seedAgentRun(projectId, "NeedsInputIdle");
    const checkpointAt = new Date("2026-09-26T09:00:00.000Z");
    await db
      .update(runs)
      .set({ checkpointAt })
      .where(eq(runs.id, parkedRunId));
    const { hostId } = await seedRetainedOutboundOwner(
      testDatabase.db,
      parkedRunId,
    );
    resetResolverForTests();

    // Limit the enrolled host to 1 slot and occupy it with another active run + slot reservation
    await pool.query(
      `UPDATE execution_host_observations SET owner_slots = 1 WHERE host_id = $1`,
      [hostId],
    );
    const occupantRunId = await seedAgentRun(projectId, "Running");
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await mintAssignment(tx, { runId: occupantRunId, hostId, reason: "launch" });
      const waitReason = await capacity.reserveRunHostCapacity(tx, occupantRunId);
      expect(waitReason).toBeNull();
    });

    const claim = await claimAgentResumeSlot(db, parkedRunId, hosts);
    expect(claim).toEqual({ outcome: "queued" });

    const [afterRow] = await db
      .select({
        status: runs.status,
        checkpointAt: runs.checkpointAt,
        resumeRequestedAt: runs.resumeRequestedAt,
      })
      .from(runs)
      .where(eq(runs.id, parkedRunId));
    expect(afterRow?.status).toBe("NeedsInputIdle");
    expect(afterRow?.checkpointAt?.toISOString()).toBe(
      checkpointAt.toISOString(),
    );
    expect(afterRow?.resumeRequestedAt).not.toBeNull();
    // Only the original released epoch 1 exists — no burned epoch 2!
    const assigns = await assignmentsOf(parkedRunId);
    expect(assigns).toHaveLength(1);
    expect(assigns[0]?.epoch).toBe(1);
    expect(assigns[0]?.state).toBe("released");
  });

  it("Test A (HPL-02): interactive respondToHitl defers parked agent permission when pinned host owner_slots=1 is occupied without burning epoch 2", async () => {
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "5";
    const projectId = await seedProject();
    const checkpointAt = new Date("2026-09-26T09:00:00.000Z");
    const { runId: parkedRunId, hitlId } = await parkedWithPermission(
      projectId,
      new Date("2026-09-26T09:05:00.000Z"),
    );

    await db
      .update(runs)
      .set({ checkpointAt, resumeRequestedAt: null })
      .where(eq(runs.id, parkedRunId));
    const { hostId } = await seedRetainedOutboundOwner(
      testDatabase.db,
      parkedRunId,
    );

    resetResolverForTests();

    await pool.query(
      `UPDATE execution_host_observations SET owner_slots = 1 WHERE host_id = $1`,
      [hostId],
    );
    const occupantRunId = await seedAgentRun(projectId, "Running");

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await mintAssignment(tx, {
        runId: occupantRunId,
        hostId,
        reason: "launch",
      });
      expect(
        await capacity.reserveRunHostCapacity(tx, occupantRunId),
      ).toBeNull();
    });

    const recordSuccessAudit = vi.fn(async () => {});
    const response = await respondToHitl(
      {
        runId: parkedRunId,
        hitlRequestId: hitlId,
        body: { optionId: "allow" },
      },
      {
        kind: "user",
        userId: "perm-operator",
        label: "Operator",
        preauthorizedProjectId: projectId,
      },
      { db, executionHosts: hosts, recordSuccessAudit },
    );

    expect(response.status).toBe(202);
    expect(recordSuccessAudit).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      202,
    );
    expect(await response.json()).toMatchObject({
      ok: true,
      runStatus: "NeedsInputIdle",
      state: "resume-in-progress",
    });

    const [afterRow] = await db
      .select({
        status: runs.status,
        checkpointAt: runs.checkpointAt,
        resumeRequestedAt: runs.resumeRequestedAt,
      })
      .from(runs)
      .where(eq(runs.id, parkedRunId));

    expect(afterRow?.status).toBe("NeedsInputIdle");
    expect(afterRow?.checkpointAt?.toISOString()).toBe(
      checkpointAt.toISOString(),
    );
    expect(afterRow?.resumeRequestedAt).not.toBeNull();

    const assigns = await assignmentsOf(parkedRunId);

    expect(assigns).toHaveLength(1);
    expect(assigns[0]).toMatchObject({ epoch: 1, state: "released" });
  });

  it("Test B (HPL-02): interactive respondToHitl reserves a host slot on admission and blocks a second parked run from over-admitting", async () => {
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "5";
    const projectId = await seedProject();
    const first = await parkedWithPermission(
      projectId,
      new Date("2026-09-26T10:00:00.000Z"),
    );
    const secondRunId = await seedAgentRun(projectId, "NeedsInputIdle", {
      resumeRequestedAt: new Date("2026-09-26T10:01:00.000Z"),
    });
    const { hostId } = await seedRetainedOutboundOwner(
      testDatabase.db,
      first.runId,
    );

    // Pin the second parked run to the exact same enrolled host (released epoch 1).
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await mintAssignment(tx, {
        runId: secondRunId,
        hostId,
        reason: "launch",
      });
      await releaseAssignmentForRun(tx, secondRunId, "checkpoint");
    });
    resetResolverForTests();

    await pool.query(
      `UPDATE execution_host_observations SET owner_slots = 1 WHERE host_id = $1`,
      [hostId],
    );

    const recordSuccessAudit = vi.fn(async () => {});
    const response = await respondToHitl(
      {
        runId: first.runId,
        hitlRequestId: first.hitlId,
        body: { optionId: "allow" },
      },
      {
        kind: "user",
        userId: "perm-operator",
        label: "Operator",
        preauthorizedProjectId: projectId,
      },
      { db, executionHosts: hosts, recordSuccessAudit },
    );

    expect(response.status).toBe(202);
    expect(recordSuccessAudit).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      202,
    );
    expect((await rowOf(first.runId)).status).toBe("Running");

    const { rows: slotRows } = await pool.query<{
      assignment_id: string;
      epoch: number;
    }>(
      `SELECT r.assignment_id, a.epoch
         FROM execution_host_slot_reservations r
         JOIN execution_assignments a ON a.id = r.assignment_id
        WHERE a.run_id = $1`,
      [first.runId],
    );

    expect(slotRows).toHaveLength(1);
    expect(slotRows[0]).toMatchObject({ epoch: 2 });
    expect(startAgentSession).toHaveBeenCalledExactlyOnceWith(first.runId, {
      db,
      assignmentId: slotRows[0].assignment_id,
    });

    // The second parked run on the same 1-slot host must now defer instead of over-admitting.
    const secondClaim = await claimAgentResumeSlot(db, secondRunId, hosts);

    expect(secondClaim).toEqual({ outcome: "queued" });
    expect((await rowOf(secondRunId)).status).toBe("NeedsInputIdle");
  });

  it.each(["readHostCapacityWaitReason", "reserveRunHostCapacity"] as const)(
    "reports a lost outbound lease at %s and keeps the checkpoint for retry",
    async (stage) => {
      const projectId = await seedProject();
      const checkpointAt = new Date("2026-09-26T09:00:00.000Z");
      const { runId, hitlId } = await parkedWithPermission(
        projectId,
        checkpointAt,
      );
      await db
        .update(runs)
        .set({ checkpointAt, resumeRequestedAt: null })
        .where(eq(runs.id, runId));
      const { hostId } = await seedRetainedOutboundOwner(
        testDatabase.db,
        runId,
      );
      loseLeaseBefore(hostId, stage);
      const recordSuccessAudit = vi.fn(async () => {});
      const response = await respondToHitl(
        { runId, hitlRequestId: hitlId, body: { optionId: "allow" } },
        {
          kind: "user",
          userId: "perm-operator",
          label: "Operator",
          preauthorizedProjectId: projectId,
        },
        { db, executionHosts: hosts, recordSuccessAudit },
      );

      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "delivery_unavailable" },
        terminal: false,
      });
      expect(recordSuccessAudit).not.toHaveBeenCalled();
      expect(startAgentSession).not.toHaveBeenCalled();
      const [answer] = await db
        .select()
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, hitlId));
      expect(answer).toMatchObject({
        response: { optionId: "allow" },
        respondedAt: null,
        lastDeliveryErrorCode: "EXECUTOR_UNAVAILABLE",
        lastDeliveryErrorReason: "delivery_unavailable",
      });
      const [parked] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(parked).toMatchObject({
        status: "NeedsInputIdle",
        checkpointAt,
        resumeRequestedAt: null,
      });
      expect(await assignmentsOf(runId)).toMatchObject([
        { epoch: 1, state: "released" },
      ]);
    },
  );

  it("queues a background resume if the host goes offline during reservation", async () => {
    const runId = await seedAgentRun(await seedProject(), "NeedsInputIdle");
    const { hostId } = await seedRetainedOutboundOwner(testDatabase.db, runId);
    loseLeaseBefore(hostId, "reserveRunHostCapacity");

    expect(await claimAgentResumeSlot(db, runId, hosts)).toEqual({
      outcome: "queued",
    });
    const queued = await rowOf(runId);
    expect(queued.status).toBe("NeedsInputIdle");
    expect(queued.resumeRequestedAt).not.toBeNull();
    expect(await assignmentsOf(runId)).toMatchObject([
      { epoch: 1, state: "released" },
    ]);
    expect(await claimAgentResumeSlot(db, runId, hosts)).toEqual({
      outcome: "queued",
    });
    expect((await rowOf(runId)).resumeRequestedAt).toEqual(
      queued.resumeRequestedAt,
    );
  });

  it("Test C (non-regression): interactive respondToHitl still returns HTTP 503 and records delivery failure when placement host is offline", async () => {
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "5";
    const projectId = await seedProject();
    const { runId, hitlId } = await parkedWithPermission(
      projectId,
      new Date("2026-09-26T10:00:00.000Z"),
    );

    resetResolverForTests();
    const offlineHosts = {
      ...hosts,
      transport: {
        ...hosts.transport,
        health: async (): Promise<never> => {
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "supervisor offline");
        },
      },
    };

    const response = await respondToHitl(
      {
        runId,
        hitlRequestId: hitlId,
        body: { optionId: "allow" },
      },
      {
        kind: "user",
        userId: "perm-operator",
        label: "Operator",
        preauthorizedProjectId: projectId,
      },
      { db, executionHosts: offlineHosts },
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      terminal: false,
    });
    const [hitlRow] = await db
      .select({
        lastDeliveryErrorCode: schema.hitlRequests.lastDeliveryErrorCode,
        lastDeliveryErrorReason: schema.hitlRequests.lastDeliveryErrorReason,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlId));

    expect(hitlRow).toMatchObject({
      lastDeliveryErrorCode: "EXECUTOR_UNAVAILABLE",
      lastDeliveryErrorReason: "delivery_unavailable",
    });
  });

  it("interactive respondToHitl locks runs before execution_hosts and does not deadlock with concurrent runtime event ingestion", async () => {
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "5";
    const projectId = await seedProject();
    const { runId, hitlId } = await parkedWithPermission(
      projectId,
      new Date("2026-09-26T10:00:00.000Z"),
    );
    const { hostId } = await seedRetainedOutboundOwner(testDatabase.db, runId);
    resetResolverForTests();

    // Mirror ingestPreparedBatch's ADR-167 lock order on a peer connection right
    // after Phase 1 commits and before runAgentIdleResume opens its claim tx:
    // 1) lock runs(runId) FOR UPDATE, then
    // 2) update execution_hosts(hostId) (FOR NO KEY UPDATE).
    const peer = await pool.connect();
    let peerPid = 0;
    let committed = false;
    let peerInTx = false;
    let resolvePeerLocked!: () => void;
    const peerLocked = new Promise<void>((resolve) => {
      resolvePeerLocked = resolve;
    });
    const originalReconcile = permissionResume.reconcileAgentPermissionResume;

    vi.spyOn(
      permissionResume,
      "reconcileAgentPermissionResume",
    ).mockImplementationOnce(async (...args) => {
      const result = await originalReconcile(...args);

      await peer.query("BEGIN");
      peerInTx = true;
      await declareStageDHostRegistryWriter(drizzle(peer) as unknown as Db);
      const { rows } = await peer.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );

      peerPid = rows[0]!.pid;
      await peer.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [runId]);
      resolvePeerLocked();

      return result;
    });

    const responsePromise = respondToHitl(
      {
        runId,
        hitlRequestId: hitlId,
        body: { optionId: "allow" },
      },
      {
        kind: "user",
        userId: "perm-operator",
        label: "Operator",
        preauthorizedProjectId: projectId,
      },
      { db, executionHosts: hosts },
    );

    void responsePromise.catch(() => {});

    try {
      await peerLocked;
      // Wait until runAgentIdleResume's claim transaction blocks on peer's runs lock.
      await expect
        .poll(
          async () => {
            const { rows } = await pool.query<{ pid: number }>(
              `SELECT pid FROM pg_stat_activity
                WHERE datname = current_database()
                  AND $1 = ANY(pg_blocking_pids(pid))`,
              [peerPid],
            );

            return rows.length;
          },
          { timeout: 5_000, interval: 20 },
        )
        .toBeGreaterThan(0);

      // Complete the peer's host-row update (identical to ingestPreparedBatch).
      // If claimAgentIdleSlotInTx locked execution_hosts before runs, Postgres raises 40P01 here.
      await peer.query(
        "UPDATE execution_hosts SET updated_at = now() WHERE id = $1",
        [hostId],
      );
      await peer.query("COMMIT");
      committed = true;

      const response = await responsePromise;

      expect(response.status).toBe(202);
      expect((await rowOf(runId)).status).toBe("Running");
    } finally {
      if (peerInTx && !committed) {
        await peer.query("ROLLBACK").catch(() => {});
      }
      await responsePromise.catch(() => {});
      peer.release();
    }
  });
});
