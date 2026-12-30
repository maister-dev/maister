import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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

import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import { issueToken } from "@/lib/tokens/issue";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import * as schemaModule from "@/lib/db/schema";
import { AGENT_TOKEN_SCOPES } from "@/types/token-scopes";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;
const auditMockState = vi.hoisted(() => ({
  failSuccessScopes: new Set<string>(),
}));

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/tokens/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tokens/audit")>();

  return {
    ...actual,
    recordTokenAudit: vi.fn(
      async (
        input: Parameters<typeof actual.recordTokenAudit>[0],
        d?: Parameters<typeof actual.recordTokenAudit>[1],
      ) => {
        if (
          input.result === "ok" &&
          auditMockState.failSuccessScopes.has(input.scopeUsed)
        ) {
          throw new Error("forced audit failure (atomicity test)");
        }

        return actual.recordTokenAudit(input, d);
      },
    ),
  };
});

let GET: typeof import("@/app/api/v1/ext/projects/[slug]/tasks/[taskId]/route").GET;
let PATCH: typeof import("@/app/api/v1/ext/projects/[slug]/tasks/[taskId]/route").PATCH;
let TASKS_POST: typeof import("@/app/api/v1/ext/projects/[slug]/tasks/route").POST;
let TASKS_GET: typeof import("@/app/api/v1/ext/projects/[slug]/tasks/route").GET;
let PREVIEW_POST: typeof import("@/app/api/v1/ext/projects/[slug]/tasks/creation-preview/route").POST;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "ext_tasks_id_route_test",
  });

  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeAll(async () => {
  const routeModule =
    await import("@/app/api/v1/ext/projects/[slug]/tasks/[taskId]/route");

  GET = routeModule.GET;
  PATCH = routeModule.PATCH;
  const tasksRouteModule =
    await import("@/app/api/v1/ext/projects/[slug]/tasks/route");

  TASKS_POST = tasksRouteModule.POST;
  TASKS_GET = tasksRouteModule.GET;
  PREVIEW_POST = (
    await import("@/app/api/v1/ext/projects/[slug]/tasks/creation-preview/route")
  ).POST;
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

async function seedTask(projectId: string, flowId: string, status = "Backlog") {
  const taskId = randomUUID();

  await db.insert(schema.tasks as any).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: "Test Task",
    prompt: "Do something",
    flowId,
    status,
    stage: status,
    attemptNumber: 1,
  });

  return taskId;
}

function makeRequest(
  method: string,
  taskId: string,
  body?: unknown,
): NextRequest {
  return new NextRequest(
    `http://localhost/api/v1/ext/projects/test/tasks/${taskId}`,
    {
      method,
      headers: { "content-type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
  );
}

beforeEach(async () => {
  auditMockState.failSuccessScopes.clear();
  await db.delete(schema.tokenAuditLog as any);
});

describe("GET /api/v1/ext/projects/[slug]/tasks/[taskId]", () => {
  it("missing/invalid token → 401, no audit row", async () => {
    const { slug, projectId, flowId } = {
      ...(await seedProject(`ext-task-get-${randomUUID().slice(0, 8)}`)),
    };
    const taskId = await seedTask(projectId, flowId);

    const req = makeRequest("GET", taskId);

    req.headers.set("authorization", "Bearer invalid");

    const res = await GET(req, {
      params: Promise.resolve({ slug, taskId }),
    });

    expect(res.status).toBe(401);

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(0);
  });

  it("valid token, wrong-project taskId → 404, audit row", async () => {
    const slug1 = `ext-task-cross1-${randomUUID().slice(0, 8)}`;
    const slug2 = `ext-task-cross2-${randomUUID().slice(0, 8)}`;
    const { projectId: proj1 } = await seedProject(slug1);
    const { projectId: proj2, flowId: flow2 } = await seedProject(slug2);

    const taskId = await seedTask(proj2, flow2);

    const token = await issueToken(
      { projectId: proj1, name: "Token for Proj1" },
      db,
    );

    const req = makeRequest("GET", taskId);

    req.headers.set("authorization", `Bearer ${token.secret}`);

    const res = await GET(req, {
      params: Promise.resolve({ slug: slug1, taskId }),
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
      scope_used: "tasks:read",
    });
  });

  it("valid token, correct taskId → 200 TaskDTO, audit row, no leaked fields", async () => {
    const { slug, projectId, flowId } = {
      ...(await seedProject(`ext-task-detail-${randomUUID().slice(0, 8)}`)),
    };
    const taskId = await seedTask(projectId, flowId);

    const token = await issueToken({ projectId, name: "Test Token" }, db);

    const req = makeRequest("GET", taskId);

    req.headers.set("authorization", `Bearer ${token.secret}`);

    const res = await GET(req, {
      params: Promise.resolve({ slug, taskId }),
    });

    expect(res.status).toBe(200);

    const body = await res.json();

    expect(body).toHaveProperty("id", taskId);
    expect(body).toHaveProperty("title");
    expect(body).toHaveProperty("prompt");
    expect(body).toHaveProperty("status");
    expect(body).toHaveProperty("flowId");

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
      scope_used: "tasks:read",
    });
  });
});

describe("PATCH /api/v1/ext/projects/[slug]/tasks/[taskId]", () => {
  it("missing/invalid token → 401, no audit row", async () => {
    const { slug, projectId, flowId } = {
      ...(await seedProject(`ext-patch-${randomUUID().slice(0, 8)}`)),
    };
    const taskId = await seedTask(projectId, flowId);

    const req = makeRequest("PATCH", taskId, { title: "Updated" });

    req.headers.set("authorization", "Bearer invalid");

    const res = await PATCH(req, {
      params: Promise.resolve({ slug, taskId }),
    });

    expect(res.status).toBe(401);

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(0);
  });

  it("valid token, Backlog task → 200 TaskDTO updated, audit row", async () => {
    const { slug, projectId, flowId } = {
      ...(await seedProject(`ext-patch-ok-${randomUUID().slice(0, 8)}`)),
    };
    const taskId = await seedTask(projectId, flowId, "Backlog");

    const token = await issueToken({ projectId, name: "Test Token" }, db);

    const req = makeRequest("PATCH", taskId, {
      title: "Updated Title",
      prompt: "New prompt",
    });

    req.headers.set("authorization", `Bearer ${token.secret}`);

    const res = await PATCH(req, {
      params: Promise.resolve({ slug, taskId }),
    });

    expect(res.status).toBe(200);

    const body = await res.json();

    expect(body).toHaveProperty("id", taskId);
    expect(body).toHaveProperty("title", "Updated Title");
    expect(body).toHaveProperty("prompt", "New prompt");
    expect(body).toHaveProperty("revision", 1);

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      result: "ok",
      status_code: 200,
      scope_used: "tasks:update",
    });
  });

  it("a token holding exactly AGENT_TOKEN_SCOPES may PATCH title/prompt (the triager clarify-mode grant, ADR-112)", async () => {
    const { slug, projectId, flowId } = {
      ...(await seedProject(`ext-patch-agent-${randomUUID().slice(0, 8)}`)),
    };
    const taskId = await seedTask(projectId, flowId, "Backlog");

    const token = await issueToken(
      {
        projectId,
        name: "Agent-scoped Token",
        scopes: [...AGENT_TOKEN_SCOPES],
      },
      db,
    );

    const req = makeRequest("PATCH", taskId, {
      prompt: "Sharpened statement",
    });

    req.headers.set("authorization", `Bearer ${token.secret}`);

    const res = await PATCH(req, {
      params: Promise.resolve({ slug, taskId }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      prompt: "Sharpened statement",
      revision: 1,
    });
  });

  it("forced success-audit failure rolls back the task update", async () => {
    const { slug, projectId, flowId } = {
      ...(await seedProject(`ext-patch-audit-rb-${randomUUID().slice(0, 8)}`)),
    };
    const taskId = await seedTask(projectId, flowId, "Backlog");
    const token = await issueToken({ projectId, name: "Test Token" }, db);

    auditMockState.failSuccessScopes.add("tasks:update");

    const req = makeRequest("PATCH", taskId, {
      title: "Should Not Persist",
      prompt: "Should not persist either",
    });

    req.headers.set("authorization", `Bearer ${token.secret}`);

    await expect(
      PATCH(req, {
        params: Promise.resolve({ slug, taskId }),
      }),
    ).rejects.toThrow("forced audit failure");

    const taskRows = await db
      .select()
      .from(schema.tasks as any)
      .where(eq((schema.tasks as any).id, taskId))
      .execute();

    expect(taskRows[0]).toMatchObject({
      title: "Test Task",
      prompt: "Do something",
    });

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(0);
  });

  it("valid token, non-Backlog task → 409 PRECONDITION error, audit row", async () => {
    const { slug, projectId, flowId } = {
      ...(await seedProject(`ext-patch-409-${randomUUID().slice(0, 8)}`)),
    };
    const taskId = await seedTask(projectId, flowId, "InFlight");

    const token = await issueToken({ projectId, name: "Test Token" }, db);

    const req = makeRequest("PATCH", taskId, { title: "Try to update" });

    req.headers.set("authorization", `Bearer ${token.secret}`);

    const res = await PATCH(req, {
      params: Promise.resolve({ slug, taskId }),
    });

    expect(res.status).toBe(409);

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      result: "error",
      status_code: 409,
      scope_used: "tasks:update",
    });
  });

  it("IT-DTA-04 enforces user-backed P/U exact scopes on external executionTarget writes, blocks smuggling, and round-trips replay and typed conflicts", async () => {
    const pkgDir = path.join(os.tmpdir(), `maister-dta04-${randomUUID()}`);

    await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      path.join(pkgDir, "maister-agents", "dev.md"),
      `---
name: ExtDev
description: External task developer
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: standard
---
Solve the task.
`,
      "utf8",
    );
    await writeFile(
      path.join(pkgDir, "maister-agents", "dev-off.md"),
      `---
name: ExtDevOff
description: Disabled participation developer
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: standard
---
Solve the task.
`,
      "utf8",
    );

    const suffix = randomUUID().slice(0, 8);
    const projA = await seedProject(`ext-dta04-a-${suffix}`);
    const projB = await seedProject(`ext-dta04-b-${suffix}`);
    const memberId = randomUUID();
    const viewerId = randomUUID();
    const pkgInstallId = randomUUID();
    const agentId = `dta04-${suffix}:dev`;
    const offAgentId = `dta04-${suffix}:dev-off`;
    const linkA = randomUUID();
    const offLinkA = randomUUID();
    const linkB = randomUUID();

    try {
      await testDatabase.pool.query(
        `INSERT INTO platform_runtime_settings (id, default_runner_id)
         VALUES ('singleton', $1)
         ON CONFLICT (id) DO UPDATE SET default_runner_id = EXCLUDED.default_runner_id`,
        [projA.executorId],
      );
      await testDatabase.pool.query(
        `UPDATE flows SET enablement_state = 'Enabled', trust_status = 'trusted'
          WHERE id IN ($1, $2)`,
        [projA.flowId, projB.flowId],
      );
      await db.insert(schema.users).values([
        {
          id: memberId,
          email: `dta04-member-${suffix}@test.local`,
          name: "Member",
          role: "member",
          accountStatus: "active",
        },
        {
          id: viewerId,
          email: `dta04-viewer-${suffix}@test.local`,
          name: "Viewer",
          role: "member",
          accountStatus: "active",
        },
      ]);
      await db.insert(schema.projectMembers).values([
        { projectId: projA.projectId, userId: memberId, role: "member" },
        { projectId: projA.projectId, userId: viewerId, role: "viewer" },
        { projectId: projB.projectId, userId: memberId, role: "member" },
      ]);
      await testDatabase.pool.query(
        `INSERT INTO package_installs (
           id, source_url, name, version_label, resolved_revision,
           manifest, manifest_digest, installed_path, package_status, trust_status
         ) VALUES ($1, $2, $3, '1.0.0', 'rev-1', '{}'::jsonb, 'd', $4, 'Installed', 'trusted')`,
        [pkgInstallId, `github.com/acme/dta04-${suffix}`, `dta04-${suffix}`, pkgDir],
      );
      await testDatabase.pool.query(
        `INSERT INTO project_package_attachments (id, project_id, package_install_id, package_name)
         VALUES ($1, $3, $5, $6), ($2, $4, $5, $6)`,
        [
          randomUUID(),
          randomUUID(),
          projA.projectId,
          projB.projectId,
          pkgInstallId,
          `dta04-${suffix}`,
        ],
      );
      await testDatabase.pool.query(
        `INSERT INTO agents (id, package_name, version_label, origin, name, description, kind, mode, workspace, risk_tier, triggers, source_path)
         VALUES
           ($1, $3, '1.0.0', 'git', 'ExtDev', 'd', 'code_delivery', 'session', 'worktree', 'standard', '["manual"]'::jsonb, $4),
           ($2, $3, '1.0.0', 'git', 'ExtDevOff', 'd', 'code_delivery', 'session', 'worktree', 'standard', '["manual"]'::jsonb, $5)`,
        [
          agentId,
          offAgentId,
          `dta04-${suffix}`,
          path.join(pkgDir, "maister-agents", "dev.md"),
          path.join(pkgDir, "maister-agents", "dev-off.md"),
        ],
      );
      await testDatabase.pool.query(
        `INSERT INTO agent_project_links (id, project_id, agent_id, enabled, task_participation)
         VALUES
           ($1, $4, $6, true, 'manual'),
           ($2, $4, $7, true, 'off'),
           ($3, $5, $6, true, 'manual')`,
        [
          linkA,
          offLinkA,
          linkB,
          projA.projectId,
          projB.projectId,
          agentId,
          offAgentId,
        ],
      );

      // Issue every credential archetype.
      const exactPersonal = await issueToken(
        {
          projectId: null,
          ownerUserId: memberId,
          tokenKind: "user",
          name: "Exact Personal",
          scopes: ["tasks:read", "tasks:create", "tasks:update"],
        },
        db,
      );
      const exactProjectUser = await issueToken(
        {
          projectId: projA.projectId,
          ownerUserId: memberId,
          tokenKind: "user",
          name: "Exact Project User",
          scopes: ["tasks:read", "tasks:create", "tasks:update"],
        },
        db,
      );
      const wildcardPersonal = await issueToken(
        {
          projectId: null,
          ownerUserId: memberId,
          tokenKind: "user",
          name: "Wildcard Personal",
          scopes: ["*"],
        },
        db,
      );
      const serviceKey = await issueToken(
        {
          projectId: projA.projectId,
          name: "Service Key",
          scopes: ["tasks:read", "tasks:create", "tasks:update"],
        },
        db,
      );
      const agentToken = await issueToken(
        {
          projectId: projA.projectId,
          name: "Agent Token",
          scopes: ["tasks:read", "tasks:create", "tasks:update"],
        },
        db,
      );

      await testDatabase.pool.query(
        `UPDATE project_tokens SET token_kind = 'agent', agent_id = $1 WHERE id = $2`,
        [agentId, agentToken.tokenId],
      );
      const viewerToken = await issueToken(
        {
          projectId: null,
          ownerUserId: viewerId,
          tokenKind: "user",
          name: "Viewer Personal",
          scopes: ["tasks:read", "tasks:create", "tasks:update"],
        },
        db,
      );
      const viewerProjectUser = await issueToken(
        {
          projectId: projA.projectId,
          ownerUserId: viewerId,
          tokenKind: "user",
          name: "Viewer Project User",
          scopes: ["tasks:read", "tasks:create", "tasks:update"],
        },
        db,
      );
      const crossProjectUser = await issueToken(
        {
          projectId: projB.projectId,
          ownerUserId: memberId,
          tokenKind: "user",
          name: "Project B User",
          scopes: ["tasks:read", "tasks:create", "tasks:update"],
        },
        db,
      );

      const postCreate = (
        secret: string,
        body: unknown,
        idemKey?: string,
      ) => {
        const req = new NextRequest(
          `http://localhost/api/v1/ext/projects/${projA.slug}/tasks`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${secret}`,
              "content-type": "application/json",
              ...(idemKey ? { "idempotency-key": idemKey } : {}),
            },
            body: JSON.stringify(body),
          },
        );

        return TASKS_POST(req, { params: Promise.resolve({ slug: projA.slug }) });
      };

      const patchTask = (
        secret: string,
        taskId: string,
        body: unknown,
        idemKey?: string,
      ) => {
        const req = new NextRequest(
          `http://localhost/api/v1/ext/projects/${projA.slug}/tasks/${taskId}`,
          {
            method: "PATCH",
            headers: {
              authorization: `Bearer ${secret}`,
              "content-type": "application/json",
              ...(idemKey ? { "idempotency-key": idemKey } : {}),
            },
            body: JSON.stringify(body),
          },
        );

        return PATCH(req, {
          params: Promise.resolve({ slug: projA.slug, taskId }),
        });
      };

      // 1. Unauthorized smuggling attempts are refused with 403 (or 404 for cross-project U token).
      const agentTargetBody = {
        title: "Smuggled",
        prompt: "Body",
        executionTarget: { kind: "agent", attachmentId: linkA },
      };

      for (const secret of [
        wildcardPersonal.secret,
        serviceKey.secret,
        agentToken.secret,
      ]) {
        const res = await postCreate(secret, agentTargetBody);

        expect(res.status).toBe(403);
      }
      // User-owned tokens whose owner lacks createTask or project access receive
      // existence-hiding 404 (ADR-046 / refuseGlobalOwnerAction).
      for (const secret of [
        viewerProjectUser.secret,
        viewerToken.secret,
        crossProjectUser.secret,
      ]) {
        const res = await postCreate(secret, agentTargetBody);

        expect(res.status).toBe(404);
      }

      // Legacy create WITHOUT executionTarget still succeeds for service key and wildcard personal!
      expect(
        (
          await postCreate(serviceKey.secret, {
            title: "Legacy Service Task",
            prompt: "No target",
          })
        ).status,
      ).toBe(201);
      expect(
        (
          await postCreate(wildcardPersonal.secret, {
            title: "Legacy Wildcard Task",
            prompt: "No target",
          })
        ).status,
      ).toBe(201);

      // 2. Creation preview validates explicit target eligibility and rejects off/foreign links with 422.
      const previewOk = await PREVIEW_POST(
        new NextRequest(
          `http://localhost/api/v1/ext/projects/${projA.slug}/tasks/creation-preview`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${exactPersonal.secret}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(agentTargetBody),
          },
        ),
        { params: Promise.resolve({ slug: projA.slug }) },
      );

      expect(previewOk.status).toBe(200);

      const previewIneligible = await PREVIEW_POST(
        new NextRequest(
          `http://localhost/api/v1/ext/projects/${projA.slug}/tasks/creation-preview`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${exactPersonal.secret}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              title: "Off",
              prompt: "Body",
              executionTarget: { kind: "agent", attachmentId: offLinkA },
            }),
          },
        ),
        { params: Promise.resolve({ slug: projA.slug }) },
      );

      expect(previewIneligible.status).toBe(422);

      // Foreign project B attachmentId rejected with 422 target_ineligible (non-enumerating).
      const foreignLinkRes = await postCreate(exactPersonal.secret, {
        title: "Foreign Link",
        prompt: "Body",
        executionTarget: { kind: "agent", attachmentId: linkB },
      });

      expect(foreignLinkRes.status).toBe(422);
      expect(await foreignLinkRes.json()).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "target_ineligible" },
      });

      // 3. Authorized P token creates task with executionTarget + replays idempotently; changed payload under same key -> 409.
      const createKey = `create-dta04-${randomUUID().slice(0, 8)}`;
      const create1 = await postCreate(
        exactPersonal.secret,
        {
          title: "Assigned Via Ext",
          prompt: "Implement API",
          executionTarget: { kind: "agent", attachmentId: linkA },
        },
        createKey,
      );

      expect(create1.status).toBe(201);
      const createBody1 = (await create1.json()) as { taskId: string };
      const createReplay = await postCreate(
        exactPersonal.secret,
        {
          title: "Assigned Via Ext",
          prompt: "Implement API",
          executionTarget: { kind: "agent", attachmentId: linkA },
        },
        createKey,
      );

      expect(createReplay.status).toBe(201);
      expect(await createReplay.json()).toEqual(createBody1);

      const createMismatch = await postCreate(
        exactPersonal.secret,
        {
          title: "Different Title",
          prompt: "Implement API",
          executionTarget: { kind: "agent", attachmentId: linkA },
        },
        createKey,
      );

      expect(createMismatch.status).toBe(409);

      // 4. GET detail & GET list (snapshot) return executionTarget, targetRevision, targetSource, latestPrimaryRunId.
      const getRes = await GET(
        new NextRequest(
          `http://localhost/api/v1/ext/projects/${projA.slug}/tasks/${createBody1.taskId}`,
          { headers: { authorization: `Bearer ${exactProjectUser.secret}` } },
        ),
        { params: Promise.resolve({ slug: projA.slug, taskId: createBody1.taskId }) },
      );

      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toMatchObject({
        id: createBody1.taskId,
        flowId: null,
        executionTarget: { kind: "agent", attachmentId: linkA },
        targetRevision: 1,
        targetSource: "explicit",
        latestPrimaryRunId: null,
      });

      const previousAuthSecret = process.env.AUTH_SECRET;

      process.env.AUTH_SECRET = "test-secret-for-dta04-cursor-signing";
      try {
        const listRes = await TASKS_GET(
          new NextRequest(
            `http://localhost/api/v1/ext/projects/${projA.slug}/tasks?pagination=snapshot`,
            { headers: { authorization: `Bearer ${exactProjectUser.secret}` } },
          ),
          { params: Promise.resolve({ slug: projA.slug }) },
        );

        expect(listRes.status).toBe(200);
        const listJson = (await listRes.json()) as {
          tasks: Array<{
            id: string;
            executionTarget: unknown;
            targetRevision: number;
          }>;
        };

        expect(
          listJson.tasks.find((t) => t.id === createBody1.taskId),
        ).toMatchObject({
          executionTarget: { kind: "agent", attachmentId: linkA },
          targetRevision: 1,
        });
      } finally {
        if (previousAuthSecret === undefined) {
          delete process.env.AUTH_SECRET;
        } else {
          process.env.AUTH_SECRET = previousAuthSecret;
        }
      }

      // 5. PATCH executionTarget blocks unauthorized smuggling (wildcard, service, agent), enforces stale expectedTargetRevision, and replays for U token.
      for (const secret of [
        wildcardPersonal.secret,
        serviceKey.secret,
        agentToken.secret,
      ]) {
        const res = await patchTask(secret, createBody1.taskId, {
          executionTarget: { kind: "unassigned" },
        });

        expect(res.status).toBe(403);
      }

      const stalePatch = await patchTask(
        exactProjectUser.secret,
        createBody1.taskId,
        {
          executionTarget: { kind: "flow", flowId: projA.flowId },
          expectedTargetRevision: 99,
        },
      );

      expect(stalePatch.status).toBe(409);
      expect(await stalePatch.json()).toMatchObject({
        code: "CONFLICT",
        details: { reason: "assignment_changed" },
      });

      const patchKey = `patch-dta04-${randomUUID().slice(0, 8)}`;
      // Detach reserves tasks before locking the project. A PATCH holding
      // project authority must refuse contention and leave its key reusable.
      await db.transaction(async (tx) => {
        await lockTaskLaunchReservation(tx, createBody1.taskId);
        const busy = await patchTask(
          exactProjectUser.secret,
          createBody1.taskId,
          {
            executionTarget: { kind: "flow", flowId: projA.flowId },
            expectedTargetRevision: 1,
          },
          patchKey,
        );

        expect(busy.status).toBe(409);
        expect(await busy.json()).toMatchObject({
          code: "CONFLICT",
          details: { reason: "task_reservation_busy" },
        });
      });
      const patch1 = await patchTask(
        exactProjectUser.secret,
        createBody1.taskId,
        {
          executionTarget: { kind: "flow", flowId: projA.flowId },
          expectedTargetRevision: 1,
        },
        patchKey,
      );

      expect(patch1.status).toBe(200);
      const patchedDto = await patch1.json();

      expect(patchedDto).toMatchObject({
        executionTarget: { kind: "flow", flowId: projA.flowId },
        flowId: projA.flowId,
        targetRevision: 2,
        targetSource: "explicit",
      });

      // Replay with same key returns current authorized DTO.
      const patchReplay = await patchTask(
        exactProjectUser.secret,
        createBody1.taskId,
        {
          executionTarget: { kind: "flow", flowId: projA.flowId },
          expectedTargetRevision: 1,
        },
        patchKey,
      );

      expect(patchReplay.status).toBe(200);
      expect(await patchReplay.json()).toMatchObject({
        id: createBody1.taskId,
        targetRevision: 2,
      });

      // Membership downgrade revokes replay authority immediately!
      await testDatabase.pool.query(
        `UPDATE project_members SET role = 'viewer'
          WHERE project_id = $1 AND user_id = $2`,
        [projA.projectId, memberId],
      );
      const replayAfterDowngrade = await patchTask(
        exactProjectUser.secret,
        createBody1.taskId,
        {
          executionTarget: { kind: "flow", flowId: projA.flowId },
          expectedTargetRevision: 1,
        },
        patchKey,
      );

      expect(replayAfterDowngrade.status).toBe(404);
    } finally {
      await rm(pkgDir, { recursive: true, force: true });
    }
  });
});
