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

import { addProjectMember } from "@/test-support/librarian-seed";
import {
  createPortfolioUser,
  createPortfolioProject,
  createPortfolioFlow,
  createPortfolioTask,
  createPortfolioRunner,
  portfolioSession,
} from "@/test-support/portfolio-seed";
import * as schema from "@/lib/db/schema";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let template: PostgresTestDbTemplate;
let db: StartedPostgresTestDb["db"];
let pool: StartedPostgresTestDb["pool"];

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let getCrossProjectHitlInbox: typeof import("@/lib/queries/portfolio").getCrossProjectHitlInbox;
let getPortfolio: typeof import("@/lib/queries/portfolio").getPortfolio;
let getHitlInbox: typeof import("@/lib/queries/hitl").getHitlInbox;
let getInboxCardContext: typeof import("@/lib/queries/inbox-context").getInboxCardContext;
let getRunDetail: typeof import("@/lib/queries/run").getRunDetail;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "portfolio_inbox_test",
  });

  ({ getCrossProjectHitlInbox, getPortfolio } = await import("@/lib/queries/portfolio"));
  ({ getHitlInbox } = await import("@/lib/queries/hitl"));
  ({ getInboxCardContext } = await import("@/lib/queries/inbox-context"));
  ({ getRunDetail } = await import("@/lib/queries/run"));
}, 180_000);

afterAll(async () => {
  await template?.stop();
});

beforeEach(async () => {
  const database = await template.createDatabase();

  db = database.db;
  pool = database.pool;

  return () => database.stop();
});

describe("getCrossProjectHitlInbox (M17 P5, integration)", () => {
  async function createRun(
    projectId: string,
    taskId: string,
    flowId: string,
    executorId: string,
    status: "Running" | "NeedsInput" | "NeedsInputIdle" = "NeedsInput",
  ): Promise<string> {
    const id = randomUUID();

    await db.insert(schema.runs).values({
      id,
      projectId,
      taskId,
      flowId,
      runKind: "flow",
      status,
      flowVersion: "v1.0.0",
      startedAt: new Date(),
    });
    await db
      .insert(schema.runSessions)
      .values(portfolioSession(randomUUID(), id, executorId));

    return id;
  }

  async function createScratchRun(
    projectId: string,
    userId: string,
    executorId: string,
    status: "NeedsInput" | "NeedsInputIdle" = "NeedsInput",
  ): Promise<string> {
    const id = randomUUID();

    await db.insert(schema.runs).values({
      id,
      projectId,
      taskId: null,
      flowId: null,
      runKind: "scratch",
      status,
      currentStepId: "dialog",
      flowVersion: "scratch",
      flowRevision: "manual",
      createdByUserId: userId,
      startedAt: new Date(),
    });
    await db
      .insert(schema.runSessions)
      .values(portfolioSession(randomUUID(), id, executorId));
    await db.insert(schema.scratchRuns).values({
      runId: id,
      projectId,
      name: "Scratch HITL",
      initialPrompt: "Please inspect",
      workMode: "auto",
      reasoningEffort: "high",
      planMode: "off",
      baseBranch: "main",
      baseCommit: "abcdef1",
      targetBranch: "main",
      dialogStatus: "NeedsInput",
      createdByUserId: userId,
      visibility: "project",
    });

    return id;
  }

  async function createWorkspace(
    runId: string,
    projectId: string,
  ): Promise<void> {
    await db.insert(schema.workspaces).values({
      id: `ws-${runId}`,
      runId,
      projectId,
      branch: `maister/test-${runId.slice(0, 8)}`,
      worktreePath: `/tmp/${projectId}/.maister/${runId}`,
      parentRepoPath: `/tmp/${projectId}`,
    });
  }

  async function createHitlRequest(
    id: string,
    runId: string,
    kind: "permission" | "form" | "human" | "budget_breach",
    criticality: "low" | "medium" | "high" | "critical" | null = null,
    schema_val: unknown | null = null,
    respondedAt: Date | null = null,
    createdAt: Date = new Date(),
  ): Promise<void> {
    const query = `
      INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt, criticality, responded_at, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `;

    await pool.query(query, [
      id,
      runId,
      `step-${id}`,
      kind,
      schema_val ? JSON.stringify(schema_val) : null,
      `Test prompt for ${kind}`,
      criticality,
      respondedAt,
      createdAt,
    ]);
  }

  it("projects a claimed permission on project, global and run reads until delivery", async () => {
    const admin = await createPortfolioUser(
      db,
      "admin-stored@test.com",
      "admin",
    );
    const projectId = await createPortfolioProject(db, "Stored answer");
    const flowId = await createPortfolioFlow(db, projectId);
    const runnerId = await createPortfolioRunner(db);
    const taskId = await createPortfolioTask(
      db,
      projectId,
      flowId,
      "Stored answer",
    );
    const runId = await createRun(projectId, taskId, flowId, runnerId);

    await createWorkspace(runId, projectId);
    await createHitlRequest("stored-answer", runId, "permission", null, {
      options: [{ optionId: "allow", label: "Allow" }],
      supervisorSessionId: "private-session",
    });
    expect((await getHitlInbox(projectId)).items[0]).toMatchObject({
      answerState: "open",
      storedResponse: null,
    });

    for (const response of [
      {},
      false,
      0,
      null,
      { _delivery: { commandId: "private-command" } },
    ]) {
      await pool.query(
        "UPDATE hitl_requests SET response = $1::jsonb WHERE id = $2",
        [JSON.stringify(response), "stored-answer"],
      );
      expect((await getHitlInbox(projectId)).items[0]).toMatchObject({
        answerState: "answer_stored",
        storedResponse: null,
      });
    }
    await pool.query(
      "UPDATE hitl_requests SET response = $1::jsonb WHERE id = $2",
      [
        JSON.stringify({
          optionId: "allow",
          _delivery: { commandId: "private-command" },
        }),
        "stored-answer",
      ],
    );

    const project = await getHitlInbox(projectId);
    const global = await getCrossProjectHitlInbox(admin, "admin");
    const run = await getRunDetail(runId);

    for (const item of [
      project.items[0],
      global.items[0],
      run?.pendingHitls[0],
    ]) {
      expect(item).toMatchObject({
        answerState: "answer_stored",
        storedResponse: { optionId: "allow" },
      });
      expect(JSON.stringify(item)).not.toContain("private-command");
    }
    expect(project.count).toBe(1);
    expect(global.count).toBe(1);

    await db
      .update(schema.runs)
      .set({ status: "Running" })
      .where(eq(schema.runs.id, runId));
    expect((await getHitlInbox(projectId)).items[0].answerState).toBe(
      "answer_stored",
    );
    expect(
      (await getCrossProjectHitlInbox(admin, "admin")).items[0].answerState,
    ).toBe("answer_stored");

    await pool.query(
      "UPDATE hitl_requests SET responded_at = now() WHERE id = $1",
      ["stored-answer"],
    );
    expect((await getHitlInbox(projectId)).count).toBe(0);
    expect((await getCrossProjectHitlInbox(admin, "admin")).count).toBe(0);
    expect((await getRunDetail(runId))?.pendingHitls).toEqual([]);
  });

  it("admin sees ALL pending HITL items across all projects with schema, criticality, projectSlug, projectName", async () => {
    const admin = await createPortfolioUser(db, "admin@test.com", "admin");
    const proj1 = await createPortfolioProject(db, "Project 1");
    const proj2 = await createPortfolioProject(db, "Project 2");

    const flow1 = await createPortfolioFlow(db, proj1);
    const flow2 = await createPortfolioFlow(db, proj2);
    const exec1 = await createPortfolioRunner(db);
    const exec2 = await createPortfolioRunner(db);

    const task1 = await createPortfolioTask(db, proj1, flow1, "Task 1");
    const task2 = await createPortfolioTask(db, proj2, flow2, "Task 2");

    const run1 = await createRun(proj1, task1, flow1, exec1, "NeedsInput");
    const run2 = await createRun(proj2, task2, flow2, exec2, "NeedsInput");

    await createWorkspace(run1, proj1);
    await createWorkspace(run2, proj2);

    // A real permission schema carries supervisor-internal handles
    // (requestId / supervisorSessionId / toolCall) alongside the options.
    const schema1 = {
      requestId: "req-secret-123",
      supervisorSessionId: "sup-sess-secret-abc",
      toolCall: { name: "bash", input: { command: "rm -rf /" } },
      options: [
        { optionId: "approve", label: "Approve" },
        { optionId: "reject", label: "Reject" },
      ],
    };

    await createHitlRequest("hitl-1", run1, "permission", "high", schema1);
    await createHitlRequest("hitl-2", run2, "permission", "critical", schema1);

    const result = await getCrossProjectHitlInbox(admin, "admin");

    expect(result.items).toHaveLength(2);
    expect(result.count).toBe(2);

    // Verify items carry the required fields: schema, criticality, projectId, projectSlug, projectName.
    const item1 = result.items[0];

    expect(item1).toHaveProperty("schema");
    expect(item1).toHaveProperty("criticality");
    expect(item1).toHaveProperty("projectId");
    expect(item1).toHaveProperty("projectSlug");
    expect(item1).toHaveProperty("projectName");

    // SECURITY: permission schemas carry supervisor-internal handles and MUST
    // NOT cross to the browser. The inbox item exposes options only; schema=null.
    for (const item of result.items) {
      expect(item.kind).toBe("permission");
      expect(item.schema).toBeNull();
      expect(item.options).toHaveLength(2);
    }
    const serialized = JSON.stringify(result.items);

    expect(serialized).not.toContain("req-secret-123");
    expect(serialized).not.toContain("sup-sess-secret-abc");

    // Verify content is correct.
    const criticalItem = result.items.find((i) => i.criticality === "critical");

    expect(criticalItem?.projectName).toBe("Project 2");
  });

  it("each item carries taskTitle and a stage {label,type} (inbox-card-redesign)", async () => {
    const admin = await createPortfolioUser(db, "admin@test.com", "admin");
    const proj = await createPortfolioProject(db, "Stage Project");
    const flow = await createPortfolioFlow(db, proj);
    const exec = await createPortfolioRunner(db);
    const task = await createPortfolioTask(
      db,
      proj,
      flow,
      "Refactor session store",
    );
    const run = await createRun(proj, task, flow, exec, "NeedsInput");

    await createWorkspace(run, proj);
    await createHitlRequest("hitl-stage-1", run, "human", "high");

    const result = await getCrossProjectHitlInbox(admin, "admin");

    expect(result.items).toHaveLength(1);
    const item = result.items[0];

    expect(item.taskTitle).toBe("Refactor session store");
    // label is the originating step_id; type degrades to null when the seed
    // flow has no matching graph node (the resolver never throws).
    expect(item.stage.label).toBe("step-hitl-stage-1");
    expect(item.stage).toHaveProperty("type");
  });

  it("member sees ONLY their projects' HITL; projects they are NOT a member of are absent (RBAC strict)", async () => {
    const memberUser = await createPortfolioUser(
      db,
      "member@test.com",
      "member",
    );
    const memberProj = await createPortfolioProject(db, "Member Project");
    const otherProj = await createPortfolioProject(db, "Other Project");

    // Add member to only one project.
    await addProjectMember(db, {
      userId: memberUser,
      projectId: memberProj,
      role: "member",
    });

    const flow1 = await createPortfolioFlow(db, memberProj);
    const flow2 = await createPortfolioFlow(db, otherProj);
    const exec1 = await createPortfolioRunner(db);
    const exec2 = await createPortfolioRunner(db);

    const task1 = await createPortfolioTask(db, memberProj, flow1, "Task 1");
    const task2 = await createPortfolioTask(db, otherProj, flow2, "Task 2");

    const run1 = await createRun(memberProj, task1, flow1, exec1, "NeedsInput");
    const run2 = await createRun(otherProj, task2, flow2, exec2, "NeedsInput");

    await createWorkspace(run1, memberProj);
    await createWorkspace(run2, otherProj);

    await createHitlRequest("hitl-member", run1, "permission", "high");
    await createHitlRequest("hitl-other", run2, "permission", "high");

    const result = await getCrossProjectHitlInbox(memberUser, "member");

    // Member should see exactly 1 item (from memberProj), NOT the otherProj item.
    expect(result.items).toHaveLength(1);
    expect(result.count).toBe(1);
    expect(result.items[0].projectId).toBe(memberProj);
    expect(result.items[0].projectName).toBe("Member Project");
  });

  it("sorts by criticality DESC (critical>high>medium>low>null) then by createdAt ASC (oldest first)", async () => {
    const admin = await createPortfolioUser(db, "admin@test.com", "admin");
    const proj = await createPortfolioProject(db, "Test Project");
    const flow = await createPortfolioFlow(db, proj);
    const exec = await createPortfolioRunner(db);

    const task1 = await createPortfolioTask(db, proj, flow, "Task 1");
    const task2 = await createPortfolioTask(db, proj, flow, "Task 2");
    const task3 = await createPortfolioTask(db, proj, flow, "Task 3");
    const task4 = await createPortfolioTask(db, proj, flow, "Task 4");
    const task5 = await createPortfolioTask(db, proj, flow, "Task 5");

    const run1 = await createRun(proj, task1, flow, exec, "NeedsInput");
    const run2 = await createRun(proj, task2, flow, exec, "NeedsInput");
    const run3 = await createRun(proj, task3, flow, exec, "NeedsInput");
    const run4 = await createRun(proj, task4, flow, exec, "NeedsInput");
    const run5 = await createRun(proj, task5, flow, exec, "NeedsInput");

    await createWorkspace(run1, proj);
    await createWorkspace(run2, proj);
    await createWorkspace(run3, proj);
    await createWorkspace(run4, proj);
    await createWorkspace(run5, proj);

    // Create HITL with varying criticalities and creation times (to test both sort axes).
    const baseTime = new Date("2026-01-01T00:00:00Z");

    // medium, created first
    await createHitlRequest(
      "hitl-1",
      run1,
      "permission",
      "medium",
      null,
      null,
      new Date(baseTime.getTime() + 0),
    );
    // low, created second
    await createHitlRequest(
      "hitl-2",
      run2,
      "permission",
      "low",
      null,
      null,
      new Date(baseTime.getTime() + 1000),
    );
    // critical, created third
    await createHitlRequest(
      "hitl-3",
      run3,
      "permission",
      "critical",
      null,
      null,
      new Date(baseTime.getTime() + 2000),
    );
    // high, created fourth (older than another high)
    await createHitlRequest(
      "hitl-4",
      run4,
      "permission",
      "high",
      null,
      null,
      new Date(baseTime.getTime() + 3000),
    );
    // high, created fifth (newer than hitl-4)
    await createHitlRequest(
      "hitl-5",
      run5,
      "permission",
      "high",
      null,
      null,
      new Date(baseTime.getTime() + 4000),
    );

    const result = await getCrossProjectHitlInbox(admin, "admin");

    expect(result.items).toHaveLength(5);

    // Verify the sort order: critical > high (oldest first) > medium > low.
    const criticalities = result.items.map((i) => i.criticality);

    expect(criticalities).toEqual([
      "critical",
      "high", // hitl-4, older
      "high", // hitl-5, newer
      "medium",
      "low",
    ]);
  });

  it("excludes answered HITL (respondedAt IS NOT NULL)", async () => {
    const admin = await createPortfolioUser(db, "admin@test.com", "admin");
    const proj = await createPortfolioProject(db, "Test Project");
    const flow = await createPortfolioFlow(db, proj);
    const exec = await createPortfolioRunner(db);

    const task1 = await createPortfolioTask(db, proj, flow, "Task 1");
    const task2 = await createPortfolioTask(db, proj, flow, "Task 2");

    const run1 = await createRun(proj, task1, flow, exec, "NeedsInput");
    const run2 = await createRun(proj, task2, flow, exec, "NeedsInput");

    await createWorkspace(run1, proj);
    await createWorkspace(run2, proj);

    // Pending (no respondedAt).
    await createHitlRequest("hitl-pending", run1, "permission", "high");
    // Answered (respondedAt set).
    await createHitlRequest(
      "hitl-answered",
      run2,
      "permission",
      "high",
      null,
      new Date("2026-01-05T00:00:00Z"),
    );

    const result = await getCrossProjectHitlInbox(admin, "admin");

    // Should only see the pending one, not the answered one.
    expect(result.items).toHaveLength(1);
    expect(result.items[0].hitlRequestId).toBe("hitl-pending");
  });

  it("getHitlInbox (single-project) now carries schema and criticality on each item", async () => {
    const proj = await createPortfolioProject(db, "Test Project");
    const flow = await createPortfolioFlow(db, proj);
    const exec = await createPortfolioRunner(db);

    const task = await createPortfolioTask(db, proj, flow, "Task");
    const run = await createRun(proj, task, flow, exec, "NeedsInput");

    await createWorkspace(run, proj);

    const schema = {
      options: [
        { optionId: "option1", label: "Label 1" },
        { optionId: "option2", label: "Label 2" },
      ],
    };

    await createHitlRequest("hitl-1", run, "form", "medium", schema);

    const result = await getHitlInbox(proj);

    expect(result.items).toHaveLength(1);
    const item = result.items[0];

    // Verify that HitlItem now carries schema and criticality.
    expect(item).toHaveProperty("schema");
    expect(item).toHaveProperty("criticality");
    expect(item.schema).toEqual(schema);
    expect(item.criticality).toBe("medium");
  });

  it("surfaces an active agent question after its source agent run is terminal", async () => {
    const admin = await createPortfolioUser(
      db,
      "admin-agent-question@test.com",
      "admin",
    );
    const proj = await createPortfolioProject(db, "Agent Question Project");
    const flow = await createPortfolioFlow(db, proj);
    const exec = await createPortfolioRunner(db);
    const task = await createPortfolioTask(
      db,
      proj,
      flow,
      "Clarify deployment",
    );
    const run = await createRun(proj, task, flow, exec, "NeedsInput");
    const agentId = `test:requesting-${randomUUID().slice(0, 8)}`;

    await db.insert(schema.agents).values({
      id: agentId,
      packageName: "test",
      versionLabel: "v1",
      origin: "authored",
      name: "Requesting agent",
      description: "Requests a clarification",
      workspace: "none",
      mode: "session",
      triggers: [],
      riskTier: "standard",
      sourcePath: "/tmp/requesting-agent.md",
    });

    await db
      .update(schema.runs)
      .set({
        runKind: "agent",
        agentId,
        status: "Done",
        endedAt: new Date(),
      })
      .where(eq(schema.runs.id, run));
    await db.insert(schema.hitlRequests).values({
      id: "hitl-agent-question",
      runId: run,
      stepId: "agent",
      kind: "agent_question",
      taskId: task,
      activationState: "active",
      reTriggerMode: "agent",
      prompt: "Which target should receive this deployment?",
      schema: {
        schemaVersion: 1,
        fields: [
          {
            name: "target",
            type: "enum",
            required: true,
            options: ["staging", "production"],
          },
        ],
      },
    });

    const projectInbox = await getHitlInbox(proj);
    const crossProjectInbox = await getCrossProjectHitlInbox(admin, "admin");

    expect(projectInbox.items).toHaveLength(1);
    expect(projectInbox.items[0]).toMatchObject({
      hitlRequestId: "hitl-agent-question",
      kind: "agent_question",
      taskTitle: "Clarify deployment",
    });
    expect(crossProjectInbox.items).toHaveLength(1);
    expect(crossProjectInbox.items[0]).toMatchObject({
      hitlRequestId: "hitl-agent-question",
      kind: "agent_question",
      projectId: proj,
    });

    await db
      .update(schema.hitlRequests)
      .set({ activationState: "pending_termination" })
      .where(eq(schema.hitlRequests.id, "hitl-agent-question"));

    await expect(getHitlInbox(proj)).resolves.toMatchObject({ count: 0 });
    await expect(
      getCrossProjectHitlInbox(admin, "admin"),
    ).resolves.toMatchObject({ count: 0 });
  });

  it("surfaces project scratch-run HITL without a flow row", async () => {
    const admin = await createPortfolioUser(
      db,
      "admin-scratch@test.com",
      "admin",
    );
    const proj = await createPortfolioProject(db, "Scratch Project");
    const exec = await createPortfolioRunner(db);
    const run = await createScratchRun(proj, admin, exec);

    await createWorkspace(run, proj);
    await createHitlRequest("hitl-scratch", run, "permission", "high", {
      options: [{ optionId: "allow", label: "Allow" }],
    });

    const projectInbox = await getHitlInbox(proj);
    const crossProjectInbox = await getCrossProjectHitlInbox(admin, "admin");

    expect(projectInbox.items).toHaveLength(1);
    expect(projectInbox.items[0]).toMatchObject({
      hitlRequestId: "hitl-scratch",
      flowRef: "scratch",
      taskRef: null,
      taskTitle: null,
    });
    expect(crossProjectInbox.items).toHaveLength(1);
    expect(crossProjectInbox.items[0]).toMatchObject({
      hitlRequestId: "hitl-scratch",
      projectId: proj,
      flowRef: "scratch",
    });
  });

  it("excludes actively claimed budget-breach rows from needs-you inboxes", async () => {
    const admin = await createPortfolioUser(
      db,
      "admin-budget-claim@test.com",
      "admin",
    );
    const proj = await createPortfolioProject(db, "Budget Claim Project");
    const flow = await createPortfolioFlow(db, proj);
    const exec = await createPortfolioRunner(db);
    const task = await createPortfolioTask(db, proj, flow, "Budget claim");
    const run = await createRun(proj, task, flow, exec, "NeedsInput");

    await createWorkspace(run, proj);
    await pool.query(
      `
        INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt, response, responded_at, created_at)
        VALUES ($1, $2, $3, 'budget_breach', $4, $5, $6, NULL, $7)
      `,
      [
        "hitl-budget-claimed",
        run,
        "budget",
        JSON.stringify({
          kind: "budget_breach",
          scope: "run",
          meter: "tokens",
          current: 1200,
          limit: 1000,
        }),
        "Budget breach",
        JSON.stringify({
          optionId: "park",
          mode: "snapshot",
          branchName: null,
          stage: "preserving",
        }),
        new Date(),
      ],
    );

    await db.insert(schema.assignments).values({
      projectId: proj, runId: run, title: "Budget breach", actionKind: "budget_breach",
      hitlRequestId: "hitl-budget-claimed",
    });
    const projectCard = async () => (await getPortfolio(admin, "admin")).projects.find((p) => p.id === proj);

    expect(await projectCard()).toMatchObject({ pendingHitlCount: 0, need: null });
    // A separate assignment without a HITL owner remains actionable on this Run.
    await db.insert(schema.assignments).values({
      projectId: proj, runId: run, title: "Take over", actionKind: "manual_takeover",
    });
    expect(await projectCard()).toMatchObject({ pendingHitlCount: 1, need: { runId: run, prompt: "Take over" } });
    await expect(getHitlInbox(proj)).resolves.toMatchObject({
      items: [],
      count: 0,
    });
    await expect(
      getCrossProjectHitlInbox(admin, "admin"),
    ).resolves.toMatchObject({
      items: [],
      count: 0,
    });

    await pool.query("UPDATE hitl_requests SET response = $1 WHERE id = $2", [
      JSON.stringify({
        optionId: "park",
        mode: "snapshot",
        branchName: null,
        stage: "failed",
      }),
      "hitl-budget-claimed",
    ]);

    const projectInbox = await getHitlInbox(proj);
    const crossProjectInbox = await getCrossProjectHitlInbox(admin, "admin");

    expect(projectInbox.items).toHaveLength(1);
    expect(projectInbox.items[0].claimStage).toBe("failed");
    expect(await projectCard()).toMatchObject({ pendingHitlCount: 2 });
    expect(crossProjectInbox.items).toHaveLength(1);
    expect(crossProjectInbox.items[0].claimStage).toBe("failed");
  });

  it("builds budget progress from scoped token spend and consecutive failure streaks", async () => {
    const proj = await createPortfolioProject(db, "Budget Progress Project");
    const flow = await createPortfolioFlow(db, proj);
    const exec = await createPortfolioRunner(db);
    const task = await createPortfolioTask(db, proj, flow, "Budget progress");
    const currentRun = await createRun(proj, task, flow, exec, "NeedsInput");
    const newestFailedRun = randomUUID();
    const priorDoneRun = randomUUID();
    const olderFailedRun = randomUUID();

    await pool.query(
      "UPDATE runs SET current_step_id = 'budget', execution_policy = $1::jsonb WHERE id = $2",
      [
        JSON.stringify({
          preset: "supervised",
          overrides: {
            budget: {
              task: {
                maxTokens: 200,
                consecutiveFailures: 3,
                wallClockMinutes: 10,
              },
            },
          },
        }),
        currentRun,
      ],
    );
    await pool.query(
      `
        INSERT INTO runs (id, project_id, task_id, flow_id, run_kind, status, flow_version, started_at)
        VALUES
          ($1, $4, $5, $6, 'flow', 'Failed', 'v1.0.0', $7),
          ($2, $4, $5, $6, 'flow', 'Done', 'v1.0.0', $8),
          ($3, $4, $5, $6, 'flow', 'Failed', 'v1.0.0', $9)
      `,
      [
        newestFailedRun,
        priorDoneRun,
        olderFailedRun,
        proj,
        task,
        flow,
        new Date("2026-07-02T10:03:00.000Z"),
        new Date("2026-07-02T10:02:00.000Z"),
        new Date("2026-07-02T10:01:00.000Z"),
      ],
    );
    await pool.query(
      `
        INSERT INTO run_cost_rollups (
          run_id, project_id, task_id, flow_id,
          input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens
        )
        VALUES
          ($1, $5, $6, $7, 40, 10, 0, 0),
          ($2, $5, $6, $7, 20, 5, 0, 0),
          ($3, $5, $6, $7, 70, 15, 0, 0),
          ($4, $5, $6, $7, 30, 7, 0, 0)
      `,
      [
        currentRun,
        newestFailedRun,
        priorDoneRun,
        olderFailedRun,
        proj,
        task,
        flow,
      ],
    );
    await pool.query(
      `
        INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
        VALUES
          ($1, $3, 'budget', 'ai_coding', 1, 'Failed', now()),
          ($2, $3, 'budget', 'ai_coding', 2, 'Failed', now())
      `,
      [randomUUID(), randomUUID(), currentRun],
    );
    await createHitlRequest(
      "hitl-budget-progress",
      currentRun,
      "budget_breach",
      "high",
      {
        kind: "budget_breach",
        scope: "task",
        meter: "wallclock",
        current: 12,
        limit: 10,
      },
    );

    const context = await getInboxCardContext({
      id: currentRun,
      projectId: proj,
      currentStepId: "budget",
      flowRevisionId: null,
      flowId: flow,
    });

    expect(context.budgetProgress?.budgetByDimension.tokens).toEqual({
      limit: 200,
      spent: 197,
      source: "value",
    });
    expect(context.budgetProgress?.budgetByDimension.failures).toEqual({
      limit: 3,
      spent: 1,
      source: "value",
    });
    expect(context.budgetProgress?.breach).toMatchObject({
      dimension: "wallclock",
      limit: 10,
      spent: 12,
    });
  });
});
