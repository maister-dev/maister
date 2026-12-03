import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { POST as stopSlot } from "@/app/api/admin/execution-host/slots/[runId]/stop/route";
import * as fullSchema from "@/lib/db/schema";
import {
  getAdminExecutionHostStatus,
  requireAdminExecutionHostStatus,
  type AdminActiveSlot,
} from "@/lib/execution-host/admin-status";
import {
  getCostSummary,
  getPortfolioObservatory,
  getProjectObservatory,
} from "@/lib/queries/observatory";
import { getObservatoryOverview } from "@/lib/queries/observatory-overview";
import { loadRunTimings } from "@/lib/queries/run-timing";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import {
  seedLocalHost,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;

const getPlatformStatusMock = vi.hoisted(() => vi.fn());
const requireGlobalRoleMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/execution-host/platform-status", () => ({
  getPlatformStatus: getPlatformStatusMock,
}));

vi.mock("@/lib/authz", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/authz")>()),
  requireGlobalRole: requireGlobalRoleMock,
}));

vi.mock("@/lib/db/client", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/db/client")>()),
  getDb: () => testDatabase.db,
}));

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "admin_telemetry_stop_vis",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  getPlatformStatusMock.mockReset();
  getPlatformStatusMock.mockResolvedValue({
    kind: "unavailable",
    reason: "supervisor_down",
    message: "offline",
    sessions: [],
  });
  requireGlobalRoleMock.mockReset();

  await db.execute(sql`
    TRUNCATE
      execution_commands,
      execution_assignments,
      execution_hosts,
      node_attempt_cost_rollups,
      run_cost_rollups,
      node_attempts,
      workspaces,
      scratch_runs,
      runs,
      tasks,
      flows,
      agents,
      project_members,
      projects,
      users
    RESTART IDENTITY CASCADE
  `);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function seedUser(opts: {
  role: "admin" | "member";
  name: string;
}): Promise<{ id: string; name: string; email: string }> {
  const id = randomUUID();
  const email = `${opts.name.toLowerCase().replace(/\s+/g, "-")}-${id.slice(0, 6)}@admin-vis.test`;

  await db.insert(schema.users).values({
    id,
    name: opts.name,
    email,
    passwordHash: "x",
    role: opts.role,
    accountStatus: "active",
  });

  return { id, name: opts.name, email };
}

async function seedProject(name: string): Promise<{
  id: string;
  slug: string;
  name: string;
}> {
  const id = randomUUID();
  const slug = `adm-${id.slice(0, 8)}`;

  await db.insert(schema.projects).values({
    id,
    taskKey: `A${id.replace(/-/g, "").slice(0, 6)}`.toUpperCase(),
    slug,
    name,
    repoPath: `/repos/${slug}`,
    maisterYamlPath: `/repos/${slug}/maister.yaml`,
  });

  return { id, slug, name };
}

describe("VIS-10 & VIS-12: Admin Execution Host activeSlots & Observatory visibility", () => {
  it("reports the winning Scratch state when an admin stop loses the settlement lock", async () => {
    const admin = await seedUser({ role: "admin", name: "Stop Operator" });
    const author = await seedUser({ role: "member", name: "Scratch Author" });
    const project = await seedProject("Settlement Project");
    const { runId } = await seedScratchRun(testDatabase.db, {
      projectId: project.id,
      createdByUserId: author.id,
      visibility: "private",
      status: "Running",
      dialogStatus: "Running",
      name: "CANARY_PRIVATE_SETTLEMENT",
    });

    requireGlobalRoleMock.mockResolvedValue(admin);
    const locked = Promise.withResolvers<number>();
    const finish = Promise.withResolvers<void>();
    const fixtureDb = testDatabase.db as unknown as Db;
    const completing = fixtureDb.transaction(async (tx) => {
      await lockScratchRunRows(tx, runId);
      const { rows } = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );

      locked.resolve(rows[0].pid);
      await finish.promise;
      await tx
        .update(fullSchema.scratchRuns)
        .set({ dialogStatus: "Done" })
        .where(eq(fullSchema.scratchRuns.runId, runId));
      await tx
        .update(fullSchema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(fullSchema.runs.id, runId));
    });
    const holderPid = await locked.promise;
    const stopping = stopSlot(
      new Request(
        `http://localhost/api/admin/execution-host/slots/${runId}/stop`,
        {
          method: "POST",
          headers: { origin: "http://localhost" },
        },
      ),
      { params: Promise.resolve({ runId }) },
    );

    try {
      await vi.waitFor(async () => {
        const result = await testDatabase.pool.query(
          "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [holderPid],
        );

        expect(result.rows).toHaveLength(1);
      });
    } finally {
      finish.resolve();
      await completing;
    }

    const response = await stopping;
    const body = await response.json();

    expect(response.status, JSON.stringify(body)).toBe(409);
    expect(body).toMatchObject({
      code: "CONFLICT",
      details: { reason: "slot_already_settled", runStatus: "Done" },
    });
    expect(JSON.stringify(body)).not.toContain("CANARY_PRIVATE_SETTLEMENT");
    const [settled] = await testDatabase.db
      .select({ status: fullSchema.runs.status })
      .from(fullSchema.runs)
      .where(eq(fullSchema.runs.id, runId));

    expect(settled?.status).toBe("Done");
  });

  it("VIS-10: projects activeSlots across all 5 active statuses, reuses loadRunTimings & base rollups, and anonymizes foreign private scratches", async () => {
    const admin = await seedUser({ role: "admin", name: "Admin Operator" });
    const author = await seedUser({ role: "member", name: "Scratch Author" });
    const project = await seedProject("Telemetry Project");
    const host = await seedLocalHost(db, { bootId: randomUUID() });

    const now = new Date("2026-10-15T12:05:00.000Z");
    const t0 = new Date("2026-10-15T12:00:00.000Z");
    const t1 = new Date("2026-10-15T12:01:00.000Z");
    const t2 = new Date("2026-10-15T12:03:00.000Z");

    const flowId = randomUUID();
    const taskId = randomUUID();

    await db.insert(schema.flows).values({
      id: flowId,
      projectId: project.id,
      flowRefId: "bugfix",
      source: "github.com/x/y",
      version: "v1.0.0",
      installedPath: "/tmp/flows/bugfix",
      manifest: { schemaVersion: 1, name: "Bugfix", nodes: [] },
      schemaVersion: 1,
    });
    await db.insert(schema.tasks).values({
      id: taskId,
      number: 42,
      projectId: project.id,
      title: "Fix telemetry slot",
      prompt: "Do work",
      flowId,
    });

    // 1. Flow run (Running)
    const flowRunId = randomUUID();

    await db.insert(schema.runs).values({
      id: flowRunId,
      projectId: project.id,
      taskId,
      flowId,
      runKind: "flow",
      status: "Running",
      flowVersion: "v1.0.0",
      createdByUserId: author.id,
      startedAt: t0,
    });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId: flowRunId,
      nodeId: "plan",
      nodeType: "ai_coding",
      attempt: 1,
      status: "running",
      startedAt: t1,
    });

    // 2. Agent run (NeedsInputIdle)
    await db.insert(schema.agents).values({
      id: "pkg:triage-bot",
      packageName: "pkg",
      versionLabel: "v1.0.0",
      origin: "git",
      name: "Triage Bot",
      description: "Triages issues",
      workspace: "none",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      sourcePath: "maister-agents/triage-bot.md",
    });

    const agentRunId = randomUUID();

    await db.insert(schema.runs).values({
      id: agentRunId,
      projectId: project.id,
      runKind: "agent",
      agentId: "pkg:triage-bot",
      status: "NeedsInputIdle",
      flowVersion: "agent",
      createdByUserId: author.id,
      startedAt: t0,
    });

    // 3. Project scratch (HumanWorking)
    const { runId: projectScratchId } = await seedScratchRun(db, {
      projectId: project.id,
      createdByUserId: author.id,
      visibility: "project",
      status: "HumanWorking",
      dialogStatus: "Review",
      name: "Shared Scratch Slot",
      initialPrompt: "Shared prompt",
    });

    await db
      .update(schema.runs)
      .set({ startedAt: t0 })
      .where(sql`id = ${projectScratchId}`);

    // 4. Foreign private scratch (NeedsInput) with canary fields + timing + cost
    const { runId: foreignPrivateId } = await seedScratchRun(db, {
      projectId: project.id,
      createdByUserId: author.id,
      visibility: "private",
      status: "NeedsInput",
      dialogStatus: "NeedsInput",
      name: "CANARY_PRIVATE_NAME_881",
      initialPrompt: "CANARY_PRIVATE_PROMPT_881",
    });

    await db
      .update(schema.runs)
      .set({ startedAt: t0 })
      .where(sql`id = ${foreignPrivateId}`);
    await db
      .update(schema.scratchRuns)
      .set({ errorMessage: "CANARY_PRIVATE_ERR_881" })
      .where(sql`run_id = ${foreignPrivateId}`);
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId: foreignPrivateId,
      projectId: project.id,
      branch: "maister/canary-private-branch-881",
      worktreePath: `/wt/${foreignPrivateId}`,
      parentRepoPath: `/repos/${project.slug}`,
    });

    const assignmentId = randomUUID();

    await db.insert(schema.executionAssignments).values({
      id: assignmentId,
      runId: foreignPrivateId,
      executionHostId: host.id,
      epoch: 1,
      state: "active",
      placementReason: "launch",
    });
    await db.insert(schema.executionCommands).values({
      id: randomUUID(),
      runId: foreignPrivateId,
      executionAssignmentId: assignmentId,
      executionHostId: host.id,
      assignmentEpoch: 1,
      kind: "session.prompt",
      ownerKind: "scratch_message",
      ownerRef: { kind: "scratch_message", messageId: "msg-1" },
      logicalOperationKey: `scratch-msg-${foreignPrivateId}-1`,
      requestSchema: "maister.command.request.v1",
      requestSha256: "a".repeat(64),
      maxAttempts: 1,
      state: "succeeded",
      acceptedAt: t1,
      completedAt: t2,
    });
    await db.insert(schema.runCostRollups).values({
      runId: foreignPrivateId,
      projectId: project.id,
      inputTokens: 200,
      outputTokens: 100,
      cacheReadTokens: 40,
      cacheCreationTokens: 10,
      resumeInputTokens: 500,
      resumeOutputTokens: 250,
    });

    // 5. Admin's own private scratch (Pending)
    const { runId: adminPrivateId } = await seedScratchRun(db, {
      projectId: project.id,
      createdByUserId: admin.id,
      visibility: "private",
      status: "Pending",
      dialogStatus: "Starting",
      name: "Admin Own Private Scratch",
      initialPrompt: "Admin prompt",
    });

    await db
      .update(schema.runs)
      .set({ startedAt: t0 })
      .where(sql`id = ${adminPrivateId}`);

    // Excluded: Done run + librarian run
    const doneRunId = randomUUID();

    await db.insert(schema.runs).values({
      id: doneRunId,
      projectId: project.id,
      runKind: "flow",
      status: "Done",
      flowVersion: "v1.0.0",
      createdByUserId: author.id,
      startedAt: t0,
      endedAt: t1,
    });

    const librarianRunId = randomUUID();

    await db.insert(schema.runs).values({
      id: librarianRunId,
      projectId: null,
      runKind: "librarian",
      status: "Running",
      flowVersion: "librarian",
      persistent: true,
      agentWorkspace: "none",
      createdByUserId: author.id,
      startedAt: t0,
    });

    requireGlobalRoleMock.mockResolvedValue({
      id: admin.id,
      role: "admin",
      email: admin.email,
      name: admin.name,
    });

    const status = await requireAdminExecutionHostStatus({
      db: db as never,
      now,
    });

    expect(Array.isArray(status.activeSlots)).toBe(true);
    const slots = status.activeSlots as readonly AdminActiveSlot[];

    expect(slots).toHaveLength(5);
    expect(slots.map((s) => s.runId)).not.toContain(doneRunId);
    expect(slots.map((s) => s.runId)).not.toContain(librarianRunId);

    const foreignSlot = slots.find((s) => s.runId === foreignPrivateId)!;
    const expectedTimings = await loadRunTimings(
      db as never,
      [foreignPrivateId],
      now,
    );
    const expectedTiming = expectedTimings.get(foreignPrivateId)!;

    expect(foreignSlot).toMatchObject({
      runId: foreignPrivateId,
      type: "private_scratch",
      status: "NeedsInput",
      author: { id: author.id, name: author.name, email: author.email },
      project: { id: project.id, slug: project.slug, name: project.name },
      elapsedMs: expectedTiming.durationMs,
      executionMs: expectedTiming.executionMs,
      usage: {
        inputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 40,
        cacheCreationTokens: 10,
        totalTokens: 350,
      },
      title: null,
      href: null,
      canOpen: false,
      canOperationalStop: true,
    });

    const serialized = JSON.stringify(slots);

    expect(serialized).not.toContain("CANARY_PRIVATE_NAME_881");
    expect(serialized).not.toContain("CANARY_PRIVATE_PROMPT_881");
    expect(serialized).not.toContain("canary-private-branch-881");
    expect(serialized).not.toContain("CANARY_PRIVATE_ERR_881");

    const projectScratchSlot = slots.find((s) => s.runId === projectScratchId)!;

    expect(projectScratchSlot).toMatchObject({
      type: "project_scratch",
      status: "HumanWorking",
      title: "Shared Scratch Slot",
      href: `/scratch-runs/${projectScratchId}`,
      canOpen: true,
      canOperationalStop: true,
    });

    const flowSlot = slots.find((s) => s.runId === flowRunId)!;

    expect(flowSlot).toMatchObject({
      type: "flow",
      status: "Running",
      href: `/runs/${flowRunId}`,
      canOpen: true,
      canOperationalStop: true,
    });

    const agentSlot = slots.find((s) => s.runId === agentRunId)!;

    expect(agentSlot).toMatchObject({
      type: "agent",
      status: "NeedsInputIdle",
      href: `/runs/${agentRunId}`,
      canOpen: true,
      canOperationalStop: true,
    });

    const adminOwnSlot = slots.find((s) => s.runId === adminPrivateId)!;

    expect(adminOwnSlot).toMatchObject({
      type: "private_scratch",
      status: "Pending",
      title: "Admin Own Private Scratch",
      href: `/scratch-runs/${adminPrivateId}`,
      canOpen: true,
      canOperationalStop: true,
    });

    // Also verify direct getAdminExecutionHostStatus with viewerUserId omitted anonymizes ALL private scratches
    const unviewedStatus = await getAdminExecutionHostStatus({
      db: db as never,
      now,
    });
    const unviewedSlots =
      unviewedStatus.activeSlots as readonly AdminActiveSlot[];
    const unviewedAdminOwn = unviewedSlots.find(
      (s) => s.runId === adminPrivateId,
    )!;

    expect(unviewedAdminOwn).toMatchObject({
      type: "private_scratch",
      title: null,
      href: null,
      canOpen: false,
    });
  });

  it("VIS-12: Observatory includes private scratches in anonymized aggregates for admin and filters them for non-admin members", async () => {
    const admin = await seedUser({ role: "admin", name: "Obs Admin" });
    const author = await seedUser({ role: "member", name: "Obs Author" });
    const teammate = await seedUser({ role: "member", name: "Obs Teammate" });
    const project = await seedProject("Observatory Project");

    await db.insert(schema.projectMembers).values([
      {
        id: randomUUID(),
        projectId: project.id,
        userId: author.id,
        role: "member",
      },
      {
        id: randomUUID(),
        projectId: project.id,
        userId: teammate.id,
        role: "member",
      },
    ]);

    const now = new Date("2026-10-15T12:00:00.000Z");
    const startedAt = new Date("2026-10-15T10:00:00.000Z");

    const { runId: privRunId } = await seedScratchRun(db, {
      projectId: project.id,
      createdByUserId: author.id,
      visibility: "private",
      status: "Done",
      dialogStatus: "Done",
      name: "Obs Private",
    });

    await db
      .update(schema.runs)
      .set({ startedAt, endedAt: startedAt })
      .where(sql`id = ${privRunId}`);
    await db.insert(schema.runCostRollups).values({
      runId: privRunId,
      projectId: project.id,
      inputTokens: 1000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });

    const { runId: pubRunId } = await seedScratchRun(db, {
      projectId: project.id,
      createdByUserId: author.id,
      visibility: "project",
      status: "Done",
      dialogStatus: "Done",
      name: "Obs Project",
    });

    await db
      .update(schema.runs)
      .set({ startedAt, endedAt: startedAt })
      .where(sql`id = ${pubRunId}`);
    await db.insert(schema.runCostRollups).values({
      runId: pubRunId,
      projectId: project.id,
      inputTokens: 500,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });

    const adminObs = await getPortfolioObservatory(
      admin.id,
      "admin",
      { now },
      db as never,
    );
    const authorObs = await getPortfolioObservatory(
      author.id,
      "member",
      { now },
      db as never,
    );
    const teammateObs = await getPortfolioObservatory(
      teammate.id,
      "member",
      { now },
      db as never,
    );

    expect(adminObs.overview.totals.runs.scratch).toBe(2);
    expect(adminObs.cost.totalTokens).toBe(1500);

    expect(authorObs.overview.totals.runs.scratch).toBe(2);
    expect(authorObs.cost.totalTokens).toBe(1500);

    expect(teammateObs.overview.totals.runs.scratch).toBe(1);
    expect(teammateObs.cost.totalTokens).toBe(500);

    // Project Observatory with explicit viewer
    const teammateProjObs = await getProjectObservatory(
      project.id,
      {
        now,
        viewer: { userId: teammate.id, globalRole: "member" },
      } as never,
      db as never,
    );
    const adminProjObs = await getProjectObservatory(
      project.id,
      {
        now,
        viewer: { userId: admin.id, globalRole: "admin" },
      } as never,
      db as never,
    );

    expect(teammateProjObs.overview.totals.runs.scratch).toBe(1);
    expect(teammateProjObs.cost.totalTokens).toBe(500);
    expect(
      teammateProjObs.funnel.runKinds.find((k) => k.key === "scratch")?.count,
    ).toBe(1);
    expect(adminProjObs.overview.totals.runs.scratch).toBe(2);
    expect(adminProjObs.cost.totalTokens).toBe(1500);
    expect(
      adminProjObs.funnel.runKinds.find((k) => k.key === "scratch")?.count,
    ).toBe(2);

    // An active (unended) foreign private scratch sets agentization.volatile for admin/author, NOT teammate
    const { runId: activePrivRunId } = await seedScratchRun(db, {
      projectId: project.id,
      createdByUserId: author.id,
      visibility: "private",
      status: "Running",
      dialogStatus: "Running",
      name: "Obs Active Private",
    });

    await db
      .update(schema.runs)
      .set({ startedAt, endedAt: null })
      .where(sql`id = ${activePrivRunId}`);

    const teammateProjObsActive = await getProjectObservatory(
      project.id,
      {
        now,
        viewer: { userId: teammate.id, globalRole: "member" },
      } as never,
      db as never,
    );
    const adminProjObsActive = await getProjectObservatory(
      project.id,
      {
        now,
        viewer: { userId: admin.id, globalRole: "admin" },
      } as never,
      db as never,
    );

    expect(teammateProjObsActive.agentization.volatile).toBe(false);
    expect(adminProjObsActive.agentization.volatile).toBe(true);

    // Direct getCostSummary & getObservatoryOverview with viewer
    const since = new Date("2026-09-16T00:00:00.000Z");
    const until = new Date("2026-10-16T00:00:00.000Z");
    const teammateOverview = await getObservatoryOverview(
      db as never,
      [project],
      {
        since,
        until,
        runKind: "all",
        includePlatform: false,
        includeBreakdown: true,
        viewer: { userId: teammate.id, globalRole: "member" },
      } as never,
    );

    expect(teammateOverview.totals.runs.scratch).toBe(1);
    expect(
      teammateOverview.subRows.find((r) => r.key === "kind:scratch")?.counts
        .runs.scratch,
    ).toBe(1);

    const teammateCost = await getCostSummary(db as never, [project], {
      now,
      viewer: { userId: teammate.id, globalRole: "member" },
    } as never);

    expect(teammateCost.totalTokens).toBe(500);
  });
});
