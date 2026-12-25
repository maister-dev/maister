import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { requireActiveUserById } from "@/lib/authz";
import * as schema from "@/lib/db/schema";
import { gcAgeDays } from "@/lib/instance-config";
import { addProjectMember } from "@/test-support/librarian-seed";
import {
  createPortfolioUser,
  createPortfolioProject,
  createPortfolioFlow,
  createPortfolioTask,
  createPortfolioRunner,
  portfolioSession,
} from "@/test-support/portfolio-seed";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let template: PostgresTestDbTemplate;
let db: StartedPostgresTestDb["db"];

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let getPortfolio: typeof import("@/lib/queries/portfolio").getPortfolio;
let getRailWorkspaceGroups: typeof import("@/lib/queries/portfolio").getRailWorkspaceGroups;
let getRailWorkspaces: typeof import("@/lib/queries/portfolio").getRailWorkspaces;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "portfolio_test",
  });

  ({ getPortfolio, getRailWorkspaceGroups, getRailWorkspaces } =
    await import("@/lib/queries/portfolio"));
}, 180_000);

afterAll(async () => {
  await template?.stop();
});

beforeEach(async () => {
  const database = await template.createDatabase();

  db = database.db;

  return () => database.stop();
});

describe("portfolio queries (integration)", () => {
  it("user sees only projects they are a member of", async () => {
    const user = await createPortfolioUser(db, "member@test.com", "member");
    const memberProj = await createPortfolioProject(db, "Member Project");
    const otherProj = await createPortfolioProject(db, "Other Project");

    await addProjectMember(db, {
      userId: user,
      projectId: memberProj,
      role: "member",
    });

    const memberProjects = await db
      .select()
      .from(schema.projectMembers)
      .where(eq(schema.projectMembers.userId, user));

    const projectIds = memberProjects.map((pm) => pm.projectId);

    expect(projectIds).toContain(memberProj);
    expect(projectIds).not.toContain(otherProj);
    const viewer = await requireActiveUserById(user, db);

    expect(viewer.role).toBe("member");
    const portfolio = await getPortfolio(viewer.id, viewer.role);

    expect(portfolio.projects.map((p) => p.id)).toEqual([memberProj]);
  });

  it("user with multiple project memberships sees all of them", async () => {
    const user = await createPortfolioUser(db, "multiproj@test.com", "member");
    const proj1 = await createPortfolioProject(db, "Project 1");
    const proj2 = await createPortfolioProject(db, "Project 2");
    const proj3 = await createPortfolioProject(db, "Project 3");

    await addProjectMember(db, {
      userId: user,
      projectId: proj1,
      role: "member",
    });
    await addProjectMember(db, {
      userId: user,
      projectId: proj2,
      role: "admin",
    });
    await addProjectMember(db, {
      userId: user,
      projectId: proj3,
      role: "viewer",
    });

    const memberProjects = await db
      .select()
      .from(schema.projectMembers)
      .where(eq(schema.projectMembers.userId, user));

    const projectIds = memberProjects.map((pm) => pm.projectId);

    expect(projectIds).toContain(proj1);
    expect(projectIds).toContain(proj2);
    expect(projectIds).toContain(proj3);
    expect(projectIds).toHaveLength(3);
    const portfolio = await getPortfolio(user, "member");

    expect(portfolio.projects.map((p) => p.id).sort()).toEqual(
      [proj1, proj2, proj3].sort(),
    );
  });

  it("user sees projects with different role assignments", async () => {
    const user = await createPortfolioUser(db, "roles@test.com", "member");
    const ownerProj = await createPortfolioProject(db, "Owner Project");
    const adminProj = await createPortfolioProject(db, "Admin Project");
    const memberProj = await createPortfolioProject(db, "Member Project");
    const viewerProj = await createPortfolioProject(db, "Viewer Project");

    await addProjectMember(db, {
      userId: user,
      projectId: ownerProj,
      role: "owner",
    });
    await addProjectMember(db, {
      userId: user,
      projectId: adminProj,
      role: "admin",
    });
    await addProjectMember(db, {
      userId: user,
      projectId: memberProj,
      role: "member",
    });
    await addProjectMember(db, {
      userId: user,
      projectId: viewerProj,
      role: "viewer",
    });

    const memberships = await db
      .select()
      .from(schema.projectMembers)
      .where(eq(schema.projectMembers.userId, user));

    const roleMap = Object.fromEntries(
      memberships.map((m) => [m.projectId, m.role]),
    );

    expect(roleMap[ownerProj]).toBe("owner");
    expect(roleMap[adminProj]).toBe("admin");
    expect(roleMap[memberProj]).toBe("member");
    expect(roleMap[viewerProj]).toBe("viewer");
    const portfolio = await getPortfolio(user, "member");

    expect(portfolio.projects).toHaveLength(4);
    for (const project of portfolio.projects) {
      expect(project.members).toEqual([
        expect.objectContaining({ role: roleMap[project.id] }),
      ]);
    }
  });

  it("task backlog count reflects tasks in Backlog status", async () => {
    const user = await createPortfolioUser(db, "backlog@test.com", "member");
    const project = await createPortfolioProject(db, "Backlog Test");
    const flow = await createPortfolioFlow(db, project);

    await addProjectMember(db, {
      userId: user,
      projectId: project,
      role: "member",
    });

    await createPortfolioTask(db, project, flow, "Task 1");
    await createPortfolioTask(db, project, flow, "Task 2");

    const backlogTasks = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.projectId, project));

    expect(backlogTasks).toHaveLength(2);
    expect(backlogTasks.map((task) => task.number).sort()).toEqual([1, 2]);
    const portfolio = await getPortfolio(user, "member");

    expect(portfolio.projects).toEqual([
      expect.objectContaining({ id: project, backlogCount: 2 }),
    ]);
  });

  it("multiple users can be members of the same project", async () => {
    const user1 = await createPortfolioUser(
      db,
      "proj-user1@test.com",
      "member",
    );
    const user2 = await createPortfolioUser(
      db,
      "proj-user2@test.com",
      "member",
    );
    const user3 = await createPortfolioUser(
      db,
      "proj-user3@test.com",
      "member",
    );
    const sharedProject = await createPortfolioProject(db, "Shared Project");

    await addProjectMember(db, {
      userId: user1,
      projectId: sharedProject,
      role: "owner",
    });
    await addProjectMember(db, {
      userId: user2,
      projectId: sharedProject,
      role: "admin",
    });
    await addProjectMember(db, {
      userId: user3,
      projectId: sharedProject,
      role: "member",
    });

    const members = await db
      .select()
      .from(schema.projectMembers)
      .where(eq(schema.projectMembers.projectId, sharedProject));

    expect(members).toHaveLength(3);
    expect(members.map((m) => m.userId)).toContain(user1);
    expect(members.map((m) => m.userId)).toContain(user2);
    expect(members.map((m) => m.userId)).toContain(user3);
    for (const viewer of [user1, user2, user3]) {
      const portfolio = await getPortfolio(viewer, "member");

      expect(portfolio.projects).toEqual([
        expect.objectContaining({ id: sharedProject, humansCount: 3 }),
      ]);
    }
  });

  it("user with no project memberships sees empty list", async () => {
    const user = await createPortfolioUser(db, "loner@test.com", "member");

    const memberships = await db
      .select()
      .from(schema.projectMembers)
      .where(eq(schema.projectMembers.userId, user));

    expect(memberships).toHaveLength(0);
    expect((await getPortfolio(user, "member")).projects).toEqual([]);
  });

  it("getPortfolio exposes the real run id on the Needs-You item (not the slug)", async () => {
    const user = await createPortfolioUser(db, "needs@test.com", "member");
    const project = await createPortfolioProject(db, "Needs Project");
    const flow = await createPortfolioFlow(db, project);

    await addProjectMember(db, {
      userId: user,
      projectId: project,
      role: "member",
    });

    const executorId = await createPortfolioRunner(db);

    const taskId = await createPortfolioTask(db, project, flow, "Needs Task");
    const runId = randomUUID();

    await db.insert(schema.runs).values({
      id: runId,
      taskId,
      projectId: project,
      flowId: flow,
      status: "NeedsInput",
      flowVersion: "v1.0.0",
    });
    await db
      .insert(schema.runSessions)
      .values(portfolioSession(randomUUID(), runId, executorId));
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId: project,
      branch: "maister/needs",
      worktreePath: `/wt/${runId}`,
      parentRepoPath: "/repos/needs",
    });
    await db.insert(schema.hitlRequests).values({
      id: randomUUID(),
      runId,
      stepId: "plan",
      kind: "permission",
      prompt: "needs you",
    });

    const portfolio = await getPortfolio(user, "member");
    const proj = portfolio.projects.find((p) => p.id === project);

    expect(proj?.need?.runId).toBe(runId);
    expect(proj?.need?.runId).not.toBe(proj?.slug);
  });

  it("marks portfolio configuration status unverified independently of manifest path in both role branches", async () => {
    const user = await createPortfolioUser(db, "persist@test.com", "member");

    // A DB-only project (registered with no maister.yaml → column null).
    const dbOnlyId = randomUUID();
    const dbOnlySlug = `proj-${dbOnlyId.slice(0, 8)}`;

    await db.insert(schema.projects).values({
      taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
      id: dbOnlyId,
      slug: dbOnlySlug,
      name: "DB Only",
      repoPath: `/repos/${dbOnlySlug}`,
      maisterYamlPath: null,
    });
    // createProject() sets a non-null maisterYamlPath.
    const persistedId = await createPortfolioProject(db, "Persisted");

    await addProjectMember(db, {
      userId: user,
      projectId: dbOnlyId,
      role: "owner",
    });
    await addProjectMember(db, {
      userId: user,
      projectId: persistedId,
      role: "owner",
    });

    const memberView = await getPortfolio(user, "member");

    expect(
      memberView.projects.find((p) => p.id === dbOnlyId)?.configPersistence,
    ).toEqual({
      exportState: "unverified",
      observedAt: null,
      exportRevision: "0",
    });
    expect(
      memberView.projects.find((p) => p.id === persistedId)?.configPersistence,
    ).toEqual({
      exportState: "unverified",
      observedAt: null,
      exportRevision: "0",
    });

    // The admin branch selects all columns — same derivation must hold.
    const adminView = await getPortfolio(user, "admin");

    expect(
      adminView.projects.find((p) => p.id === dbOnlyId)?.configPersistence,
    ).toEqual({
      exportState: "unverified",
      observedAt: null,
      exportRevision: "0",
    });
    expect(
      adminView.projects.find((p) => p.id === persistedId)?.configPersistence,
    ).toEqual({
      exportState: "unverified",
      observedAt: null,
      exportRevision: "0",
    });
  });

  it("counts a HumanWorking (claimed takeover) run as an active workspace", async () => {
    const user = await createPortfolioUser(
      db,
      "humanworking@test.com",
      "member",
    );
    const project = await createPortfolioProject(db, "HumanWorking Project");
    const flow = await createPortfolioFlow(db, project);
    const executorId = await createPortfolioRunner(db);

    await addProjectMember(db, {
      userId: user,
      projectId: project,
      role: "member",
    });

    const taskId = await createPortfolioTask(db, project, flow, "Claimed Task");
    const runId = randomUUID();

    await db.insert(schema.runs).values({
      id: runId,
      taskId,
      projectId: project,
      flowId: flow,
      status: "HumanWorking",
      flowVersion: "v1.0.0",
      currentStepId: "review",
      startedAt: new Date(),
    });
    await db
      .insert(schema.runSessions)
      .values(portfolioSession(randomUUID(), runId, executorId));
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId: project,
      branch: "maister/claimed",
      worktreePath: `/wt/${runId}`,
      parentRepoPath: "/repos/claimed",
    });

    const portfolio = await getPortfolio(user, "member");
    const proj = portfolio.projects.find((p) => p.id === project);

    expect(proj).toBeDefined();
    const ws = proj?.activeWorkspaces.find(
      (w) => w.branch === "maister/claimed",
    );

    expect(ws).toBeDefined();
    expect(ws?.agent).toBe("dev");
    expect(ws?.status).toBe("needs");
    expect(portfolio.totalActiveWorkspaces).toBeGreaterThanOrEqual(1);
  });

  // ADR-181 D2 (RED 3): a Failed run owes a git decision, so it is listed
  // wherever a Crashed one is — but it is NOT an attention item.
  it("lists a Failed run as an active workspace on the portfolio, rail and project page, never as a decision", async () => {
    const user = await createPortfolioUser(
      db,
      "failed-parked@test.com",
      "member",
    );
    const project = await createPortfolioProject(db, "Failed Project");
    const flow = await createPortfolioFlow(db, project);
    const executorId = await createPortfolioRunner(db);

    await addProjectMember(db, {
      userId: user,
      projectId: project,
      role: "member",
    });

    const taskId = await createPortfolioTask(db, project, flow, "Failed Task");
    const runId = randomUUID();

    const endedAt = new Date();

    await db.insert(schema.runs).values({
      id: runId,
      taskId,
      projectId: project,
      flowId: flow,
      status: "Failed",
      flowVersion: "v1.0.0",
      startedAt: new Date(),
      endedAt,
    });
    await db
      .insert(schema.runSessions)
      .values(portfolioSession(randomUUID(), runId, executorId));
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId: project,
      branch: "maister/failed-parked",
      worktreePath: `/wt/${runId}`,
      parentRepoPath: "/repos/failed",
    });

    const portfolio = await getPortfolio(user, "member");
    const proj = portfolio.projects.find((p) => p.id === project);
    const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

    expect(ws).toBeDefined();

    const railRow = (await getRailWorkspaceGroups(user, "member"))
      .flatMap((group) => group.workspaces)
      .find((row) => row.runId === runId);

    expect(railRow).toBeDefined();
    // A failed workbench reads as a failure, not as the green "Running" an
    // unmapped status used to fall through to.
    expect(railRow).toMatchObject({
      statusLabel: "Failed",
      statusTone: "crashed",
    });
    // ADR-181 (owner, 2026-09-23): the worktree counts down from `ended_at` like
    // a Done/Abandoned one — a fresh failure is well inside its window.
    expect(railRow?.ttlState).toBe("active");
    expect(railRow?.effectiveRemovalAt).toEqual(
      new Date(endedAt.getTime() + gcAgeDays() * 86_400_000),
    );

    const executingWithoutWorkspace = randomUUID();

    await db.insert(schema.runs).values({
      id: executingWithoutWorkspace,
      projectId: project,
      runKind: "flow",
      status: "Running",
      flowVersion: "v1",
    });
    const { getProjectBySlug, getProjectPageData } =
      await import("@/lib/queries/project");
    const projectRow = await getProjectBySlug(`proj-${project.slice(0, 8)}`);

    expect(projectRow).not.toBeNull();
    const page = await getProjectPageData(projectRow!);

    expect(page.activeWorkspaces.some((w) => w.runId === runId)).toBe(true);
    expect(page.executingCount).toBe(1);
    expect(
      page.activeWorkspaces.some(
        (workspace) => workspace.runId === executingWithoutWorkspace,
      ),
    ).toBe(false);

    // Attention counters are unchanged: the run is not a crashed decision and
    // adds nothing to the decisions count.
    const { listCrashedForProjects } =
      await import("@/lib/queries/decision-sources");
    const { getDecisionsCount } = await import("@/lib/queries/decisions");

    expect(
      (await listCrashedForProjects([project], { db })).map((i) => i.runId),
    ).not.toContain(runId);
    expect(
      await getDecisionsCount(user, "member", { projectId: project }),
    ).toBe(0);
  });

  // R-1/R-2/R-3 (ADR-209): rail rows AND counter follow one attention predicate.
  it("keeps only runs that need attention in the rail, with their reason, and leaves the rest reachable", async () => {
    const user = await createPortfolioUser(
      db,
      `attention-${randomUUID().slice(0, 8)}@test.com`,
      "member",
    );
    const project = await createPortfolioProject(db, "Attention Project");
    const flow = await createPortfolioFlow(db, project);

    await addProjectMember(db, {
      userId: user,
      projectId: project,
      role: "member",
    });

    let minute = 0;
    const seedRun = async (opts: {
      taskStatus?: "Backlog" | "InFlight" | "Done" | "Abandoned" | null;
      taskId?: string;
      status: schema.RunStatus;
      runKind?: "flow" | "scratch";
      ttl?: boolean;
    }): Promise<{ runId: string; taskId: string | null }> => {
      let taskId = opts.taskId ?? null;

      if (!taskId && opts.taskStatus) {
        taskId = await createPortfolioTask(db, project, flow, `Task ${minute}`);
        await db
          .update(schema.tasks)
          .set({ status: opts.taskStatus })
          .where(eq(schema.tasks.id, taskId));
      }
      const runId = randomUUID();

      minute += 1;
      await db.insert(schema.runs).values({
        id: runId,
        taskId,
        projectId: project,
        flowId: opts.runKind === "scratch" ? null : flow,
        runKind: opts.runKind ?? "flow",
        status: opts.status,
        flowVersion: "v1.0.0",
        createdByUserId: opts.runKind === "scratch" ? user : null,
        startedAt: new Date(Date.UTC(2026, 10, 15, 10, minute)),
        endedAt: ["Done", "Failed", "Crashed", "Abandoned"].includes(
          opts.status,
        )
          ? new Date(Date.UTC(2026, 10, 15, 11, minute))
          : null,
      });
      if (opts.runKind === "scratch") {
        await db.insert(schema.scratchRuns).values({
          runId,
          projectId: project,
          name: `Scratch ${minute}`,
          initialPrompt: "scratch prompt",
          baseBranch: "main",
          baseCommit: "abc123",
          dialogStatus: opts.status === "Failed" ? "Crashed" : "Running",
          createdByUserId: user,
          visibility: "project",
        });
      }
      await db.insert(schema.workspaces).values({
        id: randomUUID(),
        runId,
        projectId: project,
        branch: `maister/attention-${runId.slice(0, 8)}`,
        worktreePath: `/wt/${runId}`,
        parentRepoPath: "/repos/attention",
        scheduledRemovalAt: opts.ttl ? new Date(Date.UTC(2026, 11, 1)) : null,
      });

      return { runId, taskId };
    };

    const runningOfDoneTask = await seedRun({
      taskStatus: "Done",
      status: "Running",
    });
    const needsInput = await seedRun({
      taskStatus: "InFlight",
      status: "NeedsInput",
    });
    const review = await seedRun({ taskStatus: "InFlight", status: "Review" });
    const reviewOfDoneTask = await seedRun({
      taskStatus: "Done",
      status: "Review",
    });
    const newestFailed = await seedRun({
      taskStatus: "InFlight",
      status: "Failed",
    });
    const supersededFailed = await seedRun({
      taskStatus: "InFlight",
      status: "Failed",
    });
    const newerAttempt = await seedRun({
      taskId: supersededFailed.taskId!,
      status: "Running",
    });
    const crashedOfDoneTask = await seedRun({
      taskStatus: "Done",
      status: "Crashed",
    });
    const doneWithTtl = await seedRun({
      taskStatus: "Done",
      status: "Done",
      ttl: true,
    });
    const abandonedWithTtl = await seedRun({
      taskStatus: "Abandoned",
      status: "Abandoned",
      ttl: true,
    });
    const tasklessFailedScratch = await seedRun({
      taskStatus: null,
      status: "Failed",
      runKind: "scratch",
    });
    // MAI-27: a Done task whose successful attempt follows a Failed one.
    const mai27Failed = await seedRun({ taskStatus: "Done", status: "Failed" });
    const mai27Done = await seedRun({
      taskId: mai27Failed.taskId!,
      status: "Done",
      ttl: true,
    });

    const group = (await getRailWorkspaceGroups(user, "member")).find(
      (g) => g.projectId === project,
    );
    const reasons = Object.fromEntries(
      (group?.workspaces ?? []).map((w) => [w.runId, w.attentionReason]),
    );

    expect(reasons).toEqual({
      [runningOfDoneTask.runId]: "executing",
      [needsInput.runId]: "needs_input",
      [review.runId]: "awaiting_review",
      [reviewOfDoneTask.runId]: "unpromoted_closed_task",
      [newestFailed.runId]: "failed",
      [newerAttempt.runId]: "executing",
      [tasklessFailedScratch.runId]: "failed",
    });
    expect(group?.activeCount).toBe(7);
    for (const excluded of [
      supersededFailed,
      crashedOfDoneTask,
      doneWithTtl,
      abandonedWithTtl,
      mai27Failed,
      mai27Done,
    ]) {
      expect(reasons).not.toHaveProperty(excluded.runId);
    }

    // R-3: work that left the rail stays on the project's retained surface.
    const { getProjectBySlug, getProjectPageData } =
      await import("@/lib/queries/project");
    const page = await getProjectPageData(
      (await getProjectBySlug(`proj-${project.slice(0, 8)}`))!,
    );
    const retained = new Set(page.activeWorkspaces.map((w) => w.runId));

    for (const kept of [
      doneWithTtl,
      abandonedWithTtl,
      mai27Done,
      supersededFailed,
      crashedOfDoneTask,
    ]) {
      expect(retained.has(kept.runId)).toBe(true);
    }
  });

  it("shows scratch runs as active workspaces linked to the scratch dialog", async () => {
    const user = await createPortfolioUser(db, "scratch@test.com", "member");
    const project = await createPortfolioProject(db, "Scratch Project");
    const executorId = await createPortfolioRunner(db);

    await addProjectMember(db, {
      userId: user,
      projectId: project,
      role: "member",
    });

    const runId = randomUUID();

    await db.insert(schema.runs).values({
      id: runId,
      runKind: "scratch",
      projectId: project,
      status: "Crashed",
      flowVersion: "scratch",
      flowRevision: "manual",
    });
    await db.insert(schema.runSessions).values({
      ...portfolioSession(randomUUID(), runId, executorId),
      acpSessionId: "acp-resume-1",
    });
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId: project,
      branch: "maister/scratch/recover-me",
      worktreePath: `/wt/${runId}`,
      parentRepoPath: "/repos/scratch",
    });
    await db.insert(schema.scratchRuns).values({
      runId,
      projectId: project,
      name: "Recover me",
      initialPrompt: "Investigate this",
      baseBranch: "main",
      baseCommit: "abc123",
      dialogStatus: "Crashed",
      createdByUserId: user,
    });

    const portfolio = await getPortfolio(user, "member");
    const proj = portfolio.projects.find((p) => p.id === project);
    const scratchWorkspace = proj?.activeWorkspaces.find(
      (workspace) => workspace.runId === runId,
    );
    const groups = await getRailWorkspaceGroups(user, "member");
    const group = groups.find((candidate) => candidate.projectId === project);
    const rail = await getRailWorkspaces(user, "member");

    expect(scratchWorkspace).toMatchObject({
      runId,
      runKind: "scratch",
      href: `/scratch-runs/${runId}`,
      scratchAction: "recover",
      scratchDialogStatus: "Crashed",
    });
    expect(portfolio.totalActiveWorkspaces).toBeGreaterThanOrEqual(1);
    expect(group).toMatchObject({
      projectId: project,
      projectName: "Scratch Project",
      activeCount: 1,
      launchHref: `/scratch-runs/new?projectId=${project}`,
    });
    expect(group?.workspaces[0]).toMatchObject({
      runId,
      runKind: "scratch",
      href: `/scratch-runs/${runId}`,
      name: "Recover me",
      statusLabel: "Crashed",
      statusTone: "crashed",
      launchedBy: "User scratch@test.com",
    });
    expect(
      rail.find((workspace) => workspace.href === `/scratch-runs/${runId}`),
    ).toBeDefined();
  });

  // T16 (M15, ADR-048): MIGRATED from the M16 externalGatePending boolean to the
  // unified `readiness: ReadinessState`. A blocking external_check gate now
  // contributes through gateStatusContribution like every other kind:
  // pending|running → waiting, failed → failed, stale → stale, skipped → blocked,
  // passed → ready, overridden → overridden. The critical live-attempt +
  // latest-per-gateId collapse semantics (via liveBlockingGates) are preserved.
  async function seedRunWithExternalGate(opts: {
    runStatus: "Review" | "Done" | "Abandoned";
    gateStatus:
      "pending" | "failed" | "stale" | "passed" | "overridden" | "skipped";
    gateMode?: "blocking" | "advisory";
  }): Promise<{ userId: string; projectId: string; runId: string }> {
    const user = await createPortfolioUser(
      db,
      `ext-${randomUUID().slice(0, 8)}@test.com`,
      "member",
    );
    const project = await createPortfolioProject(db, "External Gate Project");
    const flow = await createPortfolioFlow(db, project);
    const executorId = await createPortfolioRunner(db);

    await addProjectMember(db, {
      userId: user,
      projectId: project,
      role: "member",
    });

    const taskId = await createPortfolioTask(
      db,
      project,
      flow,
      "External Gate Task",
    );
    const runId = randomUUID();
    const attemptId = randomUUID();

    await db.insert(schema.runs).values({
      id: runId,
      taskId,
      projectId: project,
      flowId: flow,
      status: opts.runStatus,
      flowVersion: "v1.0.0",
      currentStepId: "review",
      startedAt: new Date(),
      endedAt: opts.runStatus === "Review" ? undefined : new Date(),
    });
    await db
      .insert(schema.runSessions)
      .values(portfolioSession(randomUUID(), runId, executorId));
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId: project,
      branch: `maister/ext-${runId.slice(0, 8)}`,
      worktreePath: `/wt/${runId}`,
      parentRepoPath: "/repos/ext",
    });
    await db.insert(schema.nodeAttempts).values({
      id: attemptId,
      runId,
      nodeId: "review",
      nodeType: "check",
      attempt: 1,
      status: "Succeeded",
      startedAt: new Date(),
    });
    await db.insert(schema.gateResults).values({
      id: randomUUID(),
      runId,
      nodeAttemptId: attemptId,
      gateId: "ext-ci",
      kind: "external_check",
      mode: opts.gateMode ?? "blocking",
      status: opts.gateStatus,
    });

    return { userId: user, projectId: project, runId };
  }

  const EXTERNAL_STATUS_TO_READINESS = {
    pending: "waiting",
    failed: "failed",
    stale: "stale",
    skipped: "blocked",
  } as const;

  for (const [gateStatus, expected] of Object.entries(
    EXTERNAL_STATUS_TO_READINESS,
  ) as [
    keyof typeof EXTERNAL_STATUS_TO_READINESS,
    (typeof EXTERNAL_STATUS_TO_READINESS)[keyof typeof EXTERNAL_STATUS_TO_READINESS],
  ][]) {
    it(`active workspace's readiness='${expected}' for a blocking external_check that is ${gateStatus}`, async () => {
      const { userId, projectId, runId } = await seedRunWithExternalGate({
        runStatus: "Review",
        gateStatus,
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe(expected);
    });
  }

  it("active workspace's readiness='ready' for a passed blocking external_check", async () => {
    const { userId, projectId, runId } = await seedRunWithExternalGate({
      runStatus: "Review",
      gateStatus: "passed",
    });

    const portfolio = await getPortfolio(userId, "member");
    const proj = portfolio.projects.find((p) => p.id === projectId);
    const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

    expect(ws).toBeDefined();
    expect(ws?.readiness).toBe("ready");
  });

  it("a Done workspace is not active (readiness not assessed)", async () => {
    const { userId, projectId, runId } = await seedRunWithExternalGate({
      runStatus: "Done",
      gateStatus: "pending",
    });

    const portfolio = await getPortfolio(userId, "member");
    const proj = portfolio.projects.find((p) => p.id === projectId);
    const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

    expect(ws).toBeUndefined();
  });

  it("an Abandoned workspace is not active (readiness not assessed)", async () => {
    const { userId, projectId, runId } = await seedRunWithExternalGate({
      runStatus: "Abandoned",
      gateStatus: "pending",
    });

    const portfolio = await getPortfolio(userId, "member");
    const proj = portfolio.projects.find((p) => p.id === projectId);
    const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

    expect(ws).toBeUndefined();
  });

  // L2: advisory (non-blocking) external_check pending must NOT contribute.
  // Exercises the `mode === "blocking"` filter in liveBlockingGates.
  it("active workspace's readiness='ready' for an advisory external_check that is pending", async () => {
    const { userId, projectId, runId } = await seedRunWithExternalGate({
      runStatus: "Review",
      gateStatus: "pending",
      gateMode: "advisory",
    });

    const portfolio = await getPortfolio(userId, "member");
    const proj = portfolio.projects.find((p) => p.id === projectId);
    const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

    expect(ws).toBeDefined();
    expect(ws?.readiness).toBe("ready");
  });

  // M1: overridden clears enforcement but still flags the override in the summary.
  for (const gateStatus of ["overridden"] as const) {
    it(`active workspace's readiness='overridden' for a blocking external_check that is ${gateStatus}`, async () => {
      const { userId, projectId, runId } = await seedRunWithExternalGate({
        runStatus: "Review",
        gateStatus,
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe("overridden");
    });
  }

  // M1: supersede collapse — two rows on the same gateId, same live attempt.
  // Seeds a run with TWO external_check gate rows sharing the same gateId but
  // different createdAt so the latest-per-gateId collapse is exercised.
  async function seedRunWithTwoGateRows(opts: {
    olderStatus: "passed" | "stale";
    newerStatus: "passed" | "stale";
  }): Promise<{ userId: string; projectId: string; runId: string }> {
    const user = await createPortfolioUser(
      db,
      `supersede-${randomUUID().slice(0, 8)}@test.com`,
      "member",
    );
    const project = await createPortfolioProject(db, "Supersede Gate Project");
    const flow = await createPortfolioFlow(db, project);
    const executorId = await createPortfolioRunner(db);

    await addProjectMember(db, {
      userId: user,
      projectId: project,
      role: "member",
    });

    const taskId = await createPortfolioTask(
      db,
      project,
      flow,
      "Supersede Gate Task",
    );
    const runId = randomUUID();
    const attemptId = randomUUID();

    await db.insert(schema.runs).values({
      id: runId,
      taskId,
      projectId: project,
      flowId: flow,
      status: "Review",
      flowVersion: "v1.0.0",
      currentStepId: "review",
      startedAt: new Date(),
    });
    await db
      .insert(schema.runSessions)
      .values(portfolioSession(randomUUID(), runId, executorId));
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId: project,
      branch: `maister/sup-${runId.slice(0, 8)}`,
      worktreePath: `/wt/${runId}`,
      parentRepoPath: "/repos/sup",
    });
    await db.insert(schema.nodeAttempts).values({
      id: attemptId,
      runId,
      nodeId: "review",
      nodeType: "check",
      attempt: 1,
      status: "Succeeded",
      startedAt: new Date(),
    });
    // Older row on the same gateId.
    await db.insert(schema.gateResults).values({
      id: randomUUID(),
      runId,
      nodeAttemptId: attemptId,
      gateId: "ext-ci",
      kind: "external_check",
      mode: "blocking",
      status: opts.olderStatus,
      createdAt: new Date("2026-05-31T10:00:00.000Z"),
    });
    // Newer row on the same gateId — must win the collapse.
    await db.insert(schema.gateResults).values({
      id: randomUUID(),
      runId,
      nodeAttemptId: attemptId,
      gateId: "ext-ci",
      kind: "external_check",
      mode: "blocking",
      status: opts.newerStatus,
      createdAt: new Date("2026-05-31T12:00:00.000Z"),
    });

    return { userId: user, projectId: project, runId };
  }

  it("readiness='ready' when older stale row is superseded by newer passed row on same gateId", async () => {
    const { userId, projectId, runId } = await seedRunWithTwoGateRows({
      olderStatus: "stale",
      newerStatus: "passed",
    });

    const portfolio = await getPortfolio(userId, "member");
    const proj = portfolio.projects.find((p) => p.id === projectId);
    const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

    expect(ws).toBeDefined();
    expect(ws?.readiness).toBe("ready");
  });

  it("readiness='stale' when older passed row is superseded by newer stale row on same gateId", async () => {
    const { userId, projectId, runId } = await seedRunWithTwoGateRows({
      olderStatus: "passed",
      newerStatus: "stale",
    });

    const portfolio = await getPortfolio(userId, "member");
    const proj = portfolio.projects.find((p) => p.id === projectId);
    const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

    expect(ws).toBeDefined();
    expect(ws?.readiness).toBe("stale");
  });

  // M1: live-attempt collapse — a pending gate on a SUPERSEDED (non-live)
  // attempt must not contribute. Seeds two attempts on the same node; the
  // gate row sits on attempt 1 (stale) while attempt 2 is live.
  it("readiness='ready' when the pending external gate sits on a stale (non-live) attempt", async () => {
    const user = await createPortfolioUser(
      db,
      `stale-attempt-${randomUUID().slice(0, 8)}@test.com`,
      "member",
    );
    const project = await createPortfolioProject(
      db,
      "Stale Attempt Gate Project",
    );
    const flow = await createPortfolioFlow(db, project);
    const executorId = await createPortfolioRunner(db);

    await addProjectMember(db, {
      userId: user,
      projectId: project,
      role: "member",
    });

    const taskId = await createPortfolioTask(
      db,
      project,
      flow,
      "Stale Attempt Gate Task",
    );
    const runId = randomUUID();
    const staleAttemptId = randomUUID();
    const liveAttemptId = randomUUID();

    await db.insert(schema.runs).values({
      id: runId,
      taskId,
      projectId: project,
      flowId: flow,
      status: "Review",
      flowVersion: "v1.0.0",
      currentStepId: "review",
      startedAt: new Date(),
    });
    await db
      .insert(schema.runSessions)
      .values(portfolioSession(randomUUID(), runId, executorId));
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId: project,
      branch: `maister/sta-${runId.slice(0, 8)}`,
      worktreePath: `/wt/${runId}`,
      parentRepoPath: "/repos/sta",
    });
    // Superseded attempt (lower attempt number — not live).
    await db.insert(schema.nodeAttempts).values({
      id: staleAttemptId,
      runId,
      nodeId: "review",
      nodeType: "check",
      attempt: 1,
      status: "Succeeded",
      startedAt: new Date("2026-05-31T10:00:00.000Z"),
    });
    // Live attempt (higher attempt number).
    await db.insert(schema.nodeAttempts).values({
      id: liveAttemptId,
      runId,
      nodeId: "review",
      nodeType: "check",
      attempt: 2,
      status: "Succeeded",
      startedAt: new Date("2026-05-31T11:00:00.000Z"),
    });
    // Gate row sits on the STALE (non-live) attempt — must be ignored.
    await db.insert(schema.gateResults).values({
      id: randomUUID(),
      runId,
      nodeAttemptId: staleAttemptId,
      gateId: "ext-ci",
      kind: "external_check",
      mode: "blocking",
      status: "pending",
    });

    const portfolio = await getPortfolio(user, "member");
    const proj = portfolio.projects.find((p) => p.id === project);
    const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

    expect(ws).toBeDefined();
    expect(ws?.readiness).toBe("ready");
  });

  // T16 (M15, ADR-048): portfolio readiness unification. The `externalGatePending`
  // boolean is replaced with a unified `readiness: ReadinessState` computed via
  // readiness-core over the same bulk-fetched node_attempts + gate_results +
  // artifact_instances rows. The classifier is SSOT shared with board.ts,
  // getRunReadiness, and assertEvidenceReady — no per-run calls, no N+1.
  //
  // MIGRATED from externalGatePending assertions: a case that had externalGatePending=true
  // for pending external_check → readiness="waiting" (see test labels below);
  // externalGatePending=false for passed/overridden → readiness="ready";
  // externalGatePending=false for other gates → no readiness impact on that dimension.
  //
  // NEW readiness cases (mirroring board.integration.test.ts):
  // - external_check status → readiness contribution (via gateStatusContribution).
  // - required-artifact presence/validity → readiness contribution.
  // - rollup priority: failed > stale > blocked > waiting > overridden > ready.
  describe("portfolio readiness (T16)", () => {
    async function seedReviewRun(opts: {
      runStatus: schema.RunStatus;
      gates?: Array<{
        kind: schema.GateKind;
        mode: "blocking" | "advisory";
        status: schema.GateResultStatus;
      }>;
    }): Promise<{ userId: string; projectId: string; runId: string }> {
      const uniqueId = randomUUID().slice(0, 8);
      const user = await createPortfolioUser(
        db,
        `portfolio-readiness-${uniqueId}@test.com`,
        "member",
      );
      const project = await createPortfolioProject(
        db,
        `Portfolio Readiness Test ${uniqueId}`,
      );
      const executor = await createPortfolioRunner(db);
      const flow = await createPortfolioFlow(db, project);
      const task = await createPortfolioTask(
        db,
        project,
        flow,
        "Readiness Test",
      );

      await addProjectMember(db, {
        userId: user,
        projectId: project,
        role: "member",
      });

      const runId = randomUUID();
      const workspaceId = randomUUID();
      const nodeAttemptId = randomUUID();

      await db.insert(schema.runs).values({
        id: runId,
        projectId: project,
        taskId: task,
        flowId: flow,
        runKind: "flow",
        status: opts.runStatus,
        flowVersion: "v1.0.0",
        startedAt: new Date(),
      });
      await db
        .insert(schema.runSessions)
        .values(portfolioSession(randomUUID(), runId, executor));

      await db.insert(schema.workspaces).values({
        id: workspaceId,
        projectId: project,
        runId,
        branch: "readiness-test",
        worktreePath: `/tmp/test-ws-${randomUUID().slice(0, 8)}`,
        parentRepoPath: `/repos/${randomUUID().slice(0, 8)}`,
      });

      await db.insert(schema.nodeAttempts).values({
        id: nodeAttemptId,
        runId,
        nodeId: "run",
        nodeType: "cli",
        attempt: 1,
        status: "Running",
        startedAt: new Date(),
      });

      if (opts.gates && opts.gates.length > 0) {
        for (const g of opts.gates) {
          await db.insert(schema.gateResults).values({
            id: randomUUID(),
            runId,
            nodeAttemptId,
            gateId: randomUUID(),
            kind: g.kind,
            mode: g.mode,
            status: g.status,
            createdAt: new Date(),
          });
        }
      }

      return { userId: user, projectId: project, runId };
    }

    // Case 1: MIGRATED — external_check pending → readiness="waiting"
    // (formerly externalGatePending=true). Asserts the blocking external_check's
    // pending status flows through gateStatusContribution → "waiting".
    it("readiness='waiting' for a blocking external_check gate that is pending", async () => {
      const { userId, projectId, runId } = await seedReviewRun({
        runStatus: "Review",
        gates: [
          {
            kind: "external_check",
            mode: "blocking",
            status: "pending",
          },
        ],
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe("waiting");
    });

    // Case 2: MIGRATED — external_check passed → readiness="ready"
    // (formerly externalGatePending=false). Asserts passed status clears.
    it("readiness='ready' for a blocking external_check gate that is passed", async () => {
      const { userId, projectId, runId } = await seedReviewRun({
        runStatus: "Review",
        gates: [
          {
            kind: "external_check",
            mode: "blocking",
            status: "passed",
          },
        ],
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe("ready");
    });

    // Case 3: external_check failed → readiness="failed"
    // Asserts failed status blocks via priority (failed > all others).
    it("readiness='failed' for a blocking external_check gate that is failed", async () => {
      const { userId, projectId, runId } = await seedReviewRun({
        runStatus: "Review",
        gates: [
          {
            kind: "external_check",
            mode: "blocking",
            status: "failed",
          },
        ],
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe("failed");
    });

    // Case 4: external_check stale → readiness="stale"
    // Asserts stale status blocks via priority (stale > blocked, waiting, overridden).
    it("readiness='stale' for a blocking external_check gate that is stale", async () => {
      const { userId, projectId, runId } = await seedReviewRun({
        runStatus: "Review",
        gates: [
          {
            kind: "external_check",
            mode: "blocking",
            status: "stale",
          },
        ],
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe("stale");
    });

    // Case 5: external_check skipped → readiness="blocked"
    // Asserts skipped status (non-executed gate) blocks.
    it("readiness='blocked' for a blocking external_check gate that is skipped", async () => {
      const { userId, projectId, runId } = await seedReviewRun({
        runStatus: "Review",
        gates: [
          {
            kind: "external_check",
            mode: "blocking",
            status: "skipped",
          },
        ],
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe("blocked");
    });

    // Case 6: external_check overridden → readiness="overridden"
    // Asserts overridden status allows promotion but flags override.
    it("readiness='overridden' for a blocking external_check gate that is overridden", async () => {
      const { userId, projectId, runId } = await seedReviewRun({
        runStatus: "Review",
        gates: [
          {
            kind: "external_check",
            mode: "blocking",
            status: "overridden",
          },
        ],
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe("overridden");
    });

    // Case 7: advisory (non-blocking) external_check pending → readiness="ready"
    // Asserts non-blocking gates don't contribute to readiness (filtered out).
    it("readiness='ready' for an advisory external_check gate that is pending", async () => {
      const { userId, projectId, runId } = await seedReviewRun({
        runStatus: "Review",
        gates: [
          {
            kind: "external_check",
            mode: "advisory",
            status: "pending",
          },
        ],
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe("ready");
    });

    // Case 8: multiple gates with priority rollup (failed > stale > blocked)
    // Two gates: one pending (waiting), one failed (failed) → failed wins.
    it("readiness='failed' when multiple gates include failed (highest priority)", async () => {
      const { userId, projectId, runId } = await seedReviewRun({
        runStatus: "Review",
        gates: [
          {
            kind: "external_check",
            mode: "blocking",
            status: "pending",
          },
          {
            kind: "command_check",
            mode: "blocking",
            status: "failed",
          },
        ],
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe("failed");
    });

    // Case 9: multiple gates with priority rollup (stale > blocked, waiting)
    // Two gates: one waiting, one stale → stale wins.
    it("readiness='stale' when multiple gates include stale (higher priority than waiting)", async () => {
      const { userId, projectId, runId } = await seedReviewRun({
        runStatus: "Review",
        gates: [
          {
            kind: "external_check",
            mode: "blocking",
            status: "pending",
          },
          {
            kind: "command_check",
            mode: "blocking",
            status: "stale",
          },
        ],
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeDefined();
      expect(ws?.readiness).toBe("stale");
    });

    // Case 10: Done/Abandoned workspaces are not active and should not appear
    // in activeWorkspaces, so readiness is not asserted on them.
    it("Done run is not in activeWorkspaces (readiness not assessed)", async () => {
      const { userId, projectId, runId } = await seedReviewRun({
        runStatus: "Done",
        gates: [
          {
            kind: "external_check",
            mode: "blocking",
            status: "pending",
          },
        ],
      });

      const portfolio = await getPortfolio(userId, "member");
      const proj = portfolio.projects.find((p) => p.id === projectId);
      const ws = proj?.activeWorkspaces.find((w) => w.runId === runId);

      expect(ws).toBeUndefined();
    });
  });

  // Active-workspaces redesign (T1.2): the rail row now carries ticket-derived
  // names, linked flow/issue chips, and a null-safe runner detail. These cases
  // exercise the new tasks/flows joins and the null-safe fallbacks.
  describe("rail workspace redesign (T1.2)", () => {
    async function railRow(user: string, project: string, runId: string) {
      const groups = await getRailWorkspaceGroups(user, "member");
      const group = groups.find((g) => g.projectId === project);

      return group?.workspaces.find((w) => w.runId === runId);
    }

    it("flow run surfaces flowRefLabel, ticket-derived name, and KEY-N issue link", async () => {
      const user = await createPortfolioUser(
        db,
        `rail-flow-${randomUUID().slice(0, 8)}@test.com`,
        "member",
      );
      const project = await createPortfolioProject(db, "Rail Flow Project");
      const flow = await createPortfolioFlow(db, project);
      const executor = await createPortfolioRunner(db);

      await addProjectMember(db, {
        userId: user,
        projectId: project,
        role: "member",
      });

      const taskId = await createPortfolioTask(
        db,
        project,
        flow,
        "Fix the thing",
      );
      const runId = randomUUID();

      await db.insert(schema.runs).values({
        id: runId,
        taskId,
        projectId: project,
        flowId: flow,
        runKind: "flow",
        status: "Running",
        flowVersion: "v1.0.0",
        startedAt: new Date(),
      });
      await db
        .insert(schema.runSessions)
        .values(portfolioSession(randomUUID(), runId, executor));
      await db.insert(schema.workspaces).values({
        id: randomUUID(),
        runId,
        projectId: project,
        branch: "maister/fix",
        worktreePath: `/wt/${runId}`,
        parentRepoPath: `/repos/${project}`,
      });

      const [proj] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, project));
      const [task] = await db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, taskId));

      const row = await railRow(user, project, runId);

      expect(row).toBeDefined();
      expect(row?.flowRefLabel).toBe(`flow-${flow.slice(0, 8)}`);
      expect(row?.flowVersion).toBe("v1.0.0");
      expect(row?.taskKey).toBe(proj.taskKey);
      expect(row?.taskNumber).toBe(task.number);
      expect(row?.name).toBe(`${proj.taskKey}-${task.number} Fix the thing`);
      expect(row?.issueHref).toBe(
        `/projects/${proj.slug}/tasks/${task.number}`,
      );
    });

    it("runnerDetail is parsed null-safe from the runner snapshot", async () => {
      const user = await createPortfolioUser(
        db,
        `rail-runner-${randomUUID().slice(0, 8)}@test.com`,
        "member",
      );
      const project = await createPortfolioProject(db, "Rail Runner Project");
      const flow = await createPortfolioFlow(db, project);
      const executor = await createPortfolioRunner(db);

      await addProjectMember(db, {
        userId: user,
        projectId: project,
        role: "member",
      });

      const taskId = await createPortfolioTask(
        db,
        project,
        flow,
        "Runner Task",
      );
      const runId = randomUUID();

      await db.insert(schema.runs).values({
        id: runId,
        taskId,
        projectId: project,
        flowId: flow,
        runKind: "flow",
        status: "Running",
        flowVersion: "v1.0.0",
        startedAt: new Date(),
      });
      await db
        .insert(schema.runSessions)
        .values(portfolioSession(randomUUID(), runId, executor));
      await db.insert(schema.workspaces).values({
        id: randomUUID(),
        runId,
        projectId: project,
        branch: "maister/runner",
        worktreePath: `/wt/${runId}`,
        parentRepoPath: `/repos/${project}`,
      });

      const row = await railRow(user, project, runId);

      expect(row?.runnerDetail).toEqual({
        agent: "claude",
        model: "claude-sonnet-4-6",
        adapter: "claude",
        provider: "anthropic",
      });
    });

    it("scratch run linked to a task surfaces the KEY-N issue link; scratch name wins; no flow chip", async () => {
      const user = await createPortfolioUser(
        db,
        `rail-scratch-${randomUUID().slice(0, 8)}@test.com`,
        "member",
      );
      const project = await createPortfolioProject(db, "Rail Scratch Linked");
      const flow = await createPortfolioFlow(db, project);
      const executor = await createPortfolioRunner(db);

      await addProjectMember(db, {
        userId: user,
        projectId: project,
        role: "member",
      });

      const taskId = await createPortfolioTask(
        db,
        project,
        flow,
        "Linked Task",
      );
      const runId = randomUUID();

      await db.insert(schema.runs).values({
        id: runId,
        runKind: "scratch",
        projectId: project,
        status: "Running",
        flowVersion: "scratch",
        flowRevision: "manual",
        startedAt: new Date(),
      });
      await db
        .insert(schema.runSessions)
        .values(portfolioSession(randomUUID(), runId, executor));
      await db.insert(schema.workspaces).values({
        id: randomUUID(),
        runId,
        projectId: project,
        branch: "maister/scratch/linked",
        worktreePath: `/wt/${runId}`,
        parentRepoPath: `/repos/${project}`,
      });
      await db.insert(schema.scratchRuns).values({
        runId,
        projectId: project,
        name: "My scratch",
        initialPrompt: "Investigate",
        baseBranch: "main",
        baseCommit: "abc123",
        dialogStatus: "Running",
        createdByUserId: user,
        visibility: "project",
        linkedTaskId: taskId,
      });

      const [proj] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, project));
      const [task] = await db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, taskId));

      const row = await railRow(user, project, runId);

      expect(row?.issueHref).toBe(
        `/projects/${proj.slug}/tasks/${task.number}`,
      );
      expect(row?.taskNumber).toBe(task.number);
      // The editable scratch name takes precedence over the ticket-derived name.
      expect(row?.name).toBe("My scratch");
      // A scratch run has no flow → the flow chip hides.
      expect(row?.flowRefLabel).toBeNull();
      expect(row?.flowVersion).toBeNull();
    });

    it("active agent execution leaves the workspace rail and remains available through the execution population", async () => {
      const user = await createPortfolioUser(
        db,
        `rail-agent-${randomUUID().slice(0, 8)}@test.com`,
        "member",
      );
      const project = await createPortfolioProject(db, "Rail Agent Project");
      const executor = await createPortfolioRunner(db);

      await addProjectMember(db, {
        userId: user,
        projectId: project,
        role: "member",
      });

      const runId = randomUUID();

      await db.insert(schema.runs).values({
        id: runId,
        runKind: "agent",
        projectId: project,
        status: "Running",
        flowVersion: "agent",
        startedAt: new Date(),
      });
      await db
        .insert(schema.runSessions)
        .values(portfolioSession(randomUUID(), runId, executor));
      await db.insert(schema.workspaces).values({
        id: randomUUID(),
        runId,
        projectId: project,
        branch: "maister/agent-branch",
        worktreePath: `/wt/${runId}`,
        parentRepoPath: `/repos/${project}`,
      });

      expect(await railRow(user, project, runId)).toBeUndefined();
      const { getActiveAgentExecutions } =
        await import("@/lib/agents/activity-queries");

      expect(await getActiveAgentExecutions(db, [project])).toContainEqual(
        expect.objectContaining({
          runId,
          status: "Running",
          runKind: "agent",
          workspaceAvailable: true,
          agentId: null,
        }),
      );
    });
  });
});
