import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { parse } from "yaml";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { issueToken } from "@/lib/tokens/issue";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import * as schemaModule from "@/lib/db/schema";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let GET: typeof import("@/app/api/v1/ext/runs/[runId]/route").GET;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "ext_runs_id_route_test",
  });

  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeAll(async () => {
  const routeModule = await import("@/app/api/v1/ext/runs/[runId]/route");

  GET = routeModule.GET;
});

async function seedProject(slug: string) {
  const projectId = randomUUID();
  const flowId = randomUUID();
  const executorId = randomUUID();

  await db.insert(schema.projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: `Project ${slug}`,
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
  });

  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "bugfix",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/bugfix",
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

  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));

  return { slug, projectId, flowId, executorId };
}

async function seedRun(
  projectId: string,
  taskId: string,
  flowId: string,
  executorId: string,
  status: "Running" | "Waiting" = "Running",
) {
  const runId = randomUUID();
  const workspaceId = randomUUID();

  await db.insert(schema.runs as any).values({
    id: runId,
    taskId,
    projectId,
    flowId,
    status,
    scheduledRequestSnapshot: {
      version: 1,
      scheduleId: randomUUID(),
      triggerAttemptId: randomUUID(),
      requestAtLaunch: "PROTECTED-SCHEDULED-REQUEST",
    },
    flowVersion: "v1.0.0",
  });

  if (status === "Running") {
    await db.insert(schemaModule.runSessions).values({
      id: randomUUID(),
      runId,
      sessionName: "default",
      runnerId: executorId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(executorId, "claude"),
    });
  }

  await db.insert(schema.workspaces as any).values({
    id: workspaceId,
    projectId,
    runId,
    branch: "maister/test",
    worktreePath: `/tmp/wt-${runId}`,
    parentRepoPath: `/tmp/repo`,
  });

  return runId;
}

async function seedTask(projectId: string, flowId: string) {
  const taskId = randomUUID();

  await db.insert(schema.tasks as any).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: "Test Task",
    prompt: "Do something",
    flowId,
    status: "InFlight",
    stage: "InFlight",
    attemptNumber: 1,
  });

  return taskId;
}

function makeRequest(runId: string): NextRequest {
  return new NextRequest(`http://localhost/api/v1/ext/runs/${runId}`, {
    method: "GET",
  });
}

beforeEach(async () => {
  await db.delete(schema.tokenAuditLog as any);
});

describe("GET /api/v1/ext/runs/[runId]", () => {
  it("missing/invalid token → 401, no audit row", async () => {
    const { projectId, flowId, executorId } = {
      ...(await seedProject(`ext-run-get-${randomUUID().slice(0, 8)}`)),
    };
    const taskId = await seedTask(projectId, flowId);
    const runId = await seedRun(projectId, taskId, flowId, executorId);

    const req = makeRequest(runId);

    req.headers.set("authorization", "Bearer invalid");

    const res = await GET(req, {
      params: Promise.resolve({ runId }),
    });

    expect(res.status).toBe(401);

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(0);
  });

  it("valid token, wrong-project runId → 404, audit row", async () => {
    const slug1 = `ext-run-cross1-${randomUUID().slice(0, 8)}`;
    const slug2 = `ext-run-cross2-${randomUUID().slice(0, 8)}`;
    const { projectId: proj1 } = await seedProject(slug1);
    const {
      projectId: proj2,
      flowId: flow2,
      executorId: exec2,
    } = await seedProject(slug2);

    const taskId = await seedTask(proj2, flow2);
    const runId = await seedRun(proj2, taskId, flow2, exec2);

    const token = await issueToken(
      { projectId: proj1, name: "Token for Proj1" },
      db,
    );

    const req = makeRequest(runId);

    req.headers.set("authorization", `Bearer ${token.secret}`);

    const res = await GET(req, {
      params: Promise.resolve({ runId }),
    });

    expect(res.status).toBe(404);

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      result: "error",
      status_code: 404,
      scope_used: "runs:read",
    });
  });

  it.each(["Running", "Waiting"] as const)(
    "valid token receives an audited, contract-valid %s RunDTO",
    async (status) => {
      const { projectId, flowId, executorId } = {
        ...(await seedProject(`ext-run-detail-${randomUUID().slice(0, 8)}`)),
      };
      const taskId = await seedTask(projectId, flowId);
      const runId = await seedRun(
        projectId,
        taskId,
        flowId,
        executorId,
        status,
      );

      const token = await issueToken({ projectId, name: "Test Token" }, db);

      const req = makeRequest(runId);

      req.headers.set("authorization", `Bearer ${token.secret}`);

      const res = await GET(req, {
        params: Promise.resolve({ runId }),
      });

      expect(res.status).toBe(200);

      const body = await res.json();

      expect(body).toHaveProperty("id", runId);
      expect(body).toHaveProperty("taskId");
      expect(body).toHaveProperty("projectId");
      expect(body).toHaveProperty("status", status);
      const contract = parse(
        await readFile("../docs/api/external/operations.openapi.yaml", "utf8"),
      );

      expect(
        contract.components.schemas.RunDTO.properties.status.enum,
      ).toContain(body.status);
      expect(body).toHaveProperty("flowId");
      expect(body.runnerId).toBe(status === "Running" ? executorId : null);
      // Both live statuses have no terminal cause.
      expect(body.terminalCause).toBeNull();

      expect(JSON.stringify(body)).not.toContain("PROTECTED-SCHEDULED-REQUEST");
      expect(body).not.toHaveProperty("scheduledRequestSnapshot");
      // Verify no leaked fields
      expect((body as any).acp_session_id).toBeUndefined();
      expect((body as any).worktree_path).toBeUndefined();
      expect((body as any).token_hash).toBeUndefined();

      const auditRows = await db
        .select()
        .from(schema.tokenAuditLog as any)
        .execute();

      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]).toMatchObject({
        result: "ok",
        status_code: 200,
        scope_used: "runs:read",
      });
    },
  );

  // B6 (ADR-177 amendment): a Failed run says why, read from its run.failed.
  it("a Failed run carries terminalCause from its terminal event", async () => {
    const { projectId, flowId, executorId } = await seedProject(
      `ext-run-cause-${randomUUID().slice(0, 8)}`,
    );
    const taskId = await seedTask(projectId, flowId);
    const runId = await seedRun(projectId, taskId, flowId, executorId);
    const cause = {
      code: "BUDGET_EXCEEDED",
      reason: "budget_breach",
      source: "sweeper",
    };

    await db
      .update(schema.runs as any)
      .set({ status: "Failed", endedAt: new Date() })
      .where(eq(schema.runs.id, runId));
    await db.insert(schema.domainEvents as any).values({
      kind: "run.failed",
      projectId,
      runId,
      taskId,
      payload: { runId, reason: "budget_breach", cause },
      occurredAt: new Date(),
    });
    const token = await issueToken({ projectId, name: "Cause Token" }, db);
    const req = makeRequest(runId);

    req.headers.set("authorization", `Bearer ${token.secret}`);
    const res = await GET(req, { params: Promise.resolve({ runId }) });

    expect(res.status).toBe(200);
    expect((await res.json()).terminalCause).toEqual(cause);
  });
});
