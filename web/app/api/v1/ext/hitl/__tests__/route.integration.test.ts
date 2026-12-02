import { randomUUID } from "node:crypto";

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

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import * as schemaModule from "@/lib/db/schema";
import { historicalLargeAsk } from "@/test-support/structured-ask-fixture";
import { issueToken } from "@/lib/tokens/issue";
import { createHitlRequest } from "@/lib/runs/hitl-create";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let getRunHitl: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/route").GET;
let GET: typeof import("@/app/api/v1/ext/hitl/route").GET;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "ext_hitl_inbox_route_test",
  });

  db = testDatabase.db;

  const routeModule = await import("@/app/api/v1/ext/hitl/route");

  GET = routeModule.GET;
  getRunHitl = (await import("@/app/api/v1/ext/runs/[runId]/hitl/route")).GET;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  await db.delete(schema.tokenAuditLog as any);
});

async function seedUser(emailPrefix: string): Promise<string> {
  const userId = randomUUID();

  await (db as any).insert(schema.users).values({
    id: userId,
    email: `${emailPrefix}-${userId.slice(0, 8)}@example.test`,
    role: "member",
    accountStatus: "active",
    passwordHash: "x",
  });

  return userId;
}

async function seedProject(slug: string) {
  const projectId = randomUUID();
  const flowId = randomUUID();
  const runnerId = randomUUID();

  await (db as any).insert(schema.projects).values({
    id: projectId,
    slug,
    name: `Project ${slug}`,
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
  });

  await (db as any)
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));

  await (db as any).insert(schema.flows).values({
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
          id: "review",
          type: "human",
          finish: { human: { decisions: ["approve"] } },
          transitions: { approve: "done" },
        },
      ],
    },
    schemaVersion: 1,
  });

  return { projectId, slug, flowId, runnerId };
}

async function seedProjectMember(
  projectId: string,
  userId: string,
): Promise<void> {
  await (db as any).insert(schema.projectMembers).values({
    projectId,
    userId,
    role: "member",
  });
}

async function seedPendingHitl(args: {
  projectId: string;
  flowId: string;
  runnerId: string;
  title: string;
  kind?: "permission" | "form" | "human";
  declaration?: unknown;
  createdAt?: Date;
}): Promise<{ runId: string; hitlRequestId: string }> {
  const taskId = randomUUID();
  const runId = randomUUID();
  const workspaceId = randomUUID();
  const hitlRequestId = randomUUID();

  await (db as any).insert(schema.tasks).values({
    id: taskId,
    projectId: args.projectId,
    flowId: args.flowId,
    number: Math.trunc(Math.random() * 1e9) + 1,
    title: args.title,
    prompt: "Need a human decision",
    status: "InFlight",
    stage: "InFlight",
    attemptNumber: 1,
  });

  await (db as any).insert(schema.runs).values({
    id: runId,
    projectId: args.projectId,
    taskId,
    flowId: args.flowId,
    status: "NeedsInput",
    flowVersion: "v1.0.0",
    currentStepId: "review",
  });

  await (db as any).insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    runnerId: args.runnerId,
    runnerSnapshot: {
      id: args.runnerId,
      adapter: "claude",
      capabilityAgent: "claude",
      model: "sonnet",
      providerKind: "anthropic",
      provider: { kind: "anthropic" },
      permissionPolicy: "default",
    },
    capabilityAgent: "claude",
  });

  await (db as any).insert(schema.workspaces).values({
    id: workspaceId,
    projectId: args.projectId,
    runId,
    branch: `feature/${taskId.slice(0, 8)}`,
    worktreePath: `/tmp/maister/${args.projectId}/runs/${runId}`,
    parentRepoPath: `/tmp/maister/${args.projectId}`,
  });

  await (db as any).insert(schema.hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "review",
    kind: args.kind ?? "human",
    prompt: "Review deployment plan",
    schema: args.declaration ?? null,
    ...(args.createdAt ? { createdAt: args.createdAt } : {}),
  });

  return { runId, hitlRequestId };
}

async function issueGlobalUserToken(
  ownerUserId: string,
  scopes: Parameters<typeof issueToken>[0]["scopes"],
) {
  return issueToken(
    {
      projectId: null as unknown as string,
      name: "Human Inbox Token",
      tokenKind: "user",
      ownerUserId,
      scopes,
    },
    db,
  );
}

function makeRequest(token: string): NextRequest {
  return new NextRequest("http://localhost/api/v1/ext/hitl", {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
  });
}

describe("GET /api/v1/ext/hitl", () => {
  it("R1-09 pages past a retained oversized declaration and returns its authorized chunks", async () => {
    const owner = await seedUser("large-ask");
    const project = await seedProject("large-ask-" + randomUUID());
    await seedProjectMember(project.projectId, owner);
    const historical = await seedPendingHitl({
      ...project, title: "Historical", kind: "form",
      declaration: historicalLargeAsk, createdAt: new Date("2026-01-01"),
    });
    const later = await seedPendingHitl({
      ...project, title: "Later", createdAt: new Date("2026-01-02"),
    });
    const token = await issueGlobalUserToken(owner, ["hitl:inbox:read", "hitl:read"]);
    const request = (path: string) => new NextRequest("http://localhost" + path, {
      headers: { authorization: "Bearer " + token.secret },
    });
    const inbox = await GET(request("/api/v1/ext/hitl?limit=1"));
    expect(inbox.status).toBe(200);
    const page = await inbox.json();
    expect(page.items).toMatchObject([{
      hitlRequestId: historical.hitlRequestId,
      schemaTruncated: "structured_ask_schema_too_large",
      links: { schema: expect.any(String) },
    }]);
    expect(page.items[0]).not.toHaveProperty("structuredAsk");
    expect(await (await GET(request("/api/v1/ext/hitl?cursor=" + page.nextCursor))).json())
      .toMatchObject({ items: [{ hitlRequestId: later.hitlRequestId }] });

    const run = (path: string) => getRunHitl(request(path), {
      params: Promise.resolve({ runId: historical.runId }),
    });
    const runPage = await run("/api/v1/ext/runs/" + historical.runId + "/hitl");
    expect(await runPage.json()).toMatchObject({ hitl: [{
      hitlRequestId: historical.hitlRequestId,
      schemaTruncated: "structured_ask_schema_too_large",
    }] });
    const href = page.items[0].links.schema as string;
    const parts: Buffer[] = [];
    let cursor: string | null = null;

    do {
      const reply = await run(href + (cursor ? "&schemaCursor=" + cursor : ""));
      expect(reply.status).toBe(200);
      const { schemaChunk } = await reply.json();
      expect(schemaChunk).toMatchObject({ hitlRequestId: historical.hitlRequestId, encoding: "base64" });
      const bytes = Buffer.from(schemaChunk.chunk, "base64");
      expect(bytes.length).toBeLessThanOrEqual(65536);
      parts.push(bytes);
      cursor = schemaChunk.nextCursor;
    } while (cursor);

    expect((await run(href + "&limit=1")).status).toBe(422);
    expect(parts.length).toBeGreaterThan(1);
    expect(JSON.parse(Buffer.concat(parts).toString("utf8"))).toEqual(historicalLargeAsk);
    await expect((db as unknown as import("@/lib/execution-host/db").Db)
      .transaction((tx) => createHitlRequest(tx, {
        id: randomUUID(), runId: later.runId, stepId: "new", kind: "form",
        schema: historicalLargeAsk, prompt: "New oversized form",
      }))).rejects.toThrow("Structured Ask declaration exceeds 64 KiB");
  });

  it("lists pending HITL across owner-visible projects and audits project_id NULL", async () => {
    const ownerUserId = await seedUser("hitl-inbox-owner");
    const firstProject = await seedProject(
      `ext-hitl-inbox-a-${randomUUID().slice(0, 8)}`,
    );
    const secondProject = await seedProject(
      `ext-hitl-inbox-b-${randomUUID().slice(0, 8)}`,
    );

    await seedProjectMember(firstProject.projectId, ownerUserId);
    await seedProjectMember(secondProject.projectId, ownerUserId);

    const firstHitl = await seedPendingHitl({
      ...firstProject,
      title: "First visible HITL",
    });
    const secondHitl = await seedPendingHitl({
      ...secondProject,
      title: "Second visible HITL",
    });
    const token = await issueGlobalUserToken(ownerUserId, ["hitl:inbox:read"]);

    const res = await GET(makeRequest(token.secret));

    expect(res.status).toBe(200);

    const body = await res.json();

    expect(body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          projectId: firstProject.projectId,
          projectSlug: firstProject.slug,
          runId: firstHitl.runId,
          hitlRequestId: firstHitl.hitlRequestId,
          kind: "human",
        }),
        expect.objectContaining({
          projectId: secondProject.projectId,
          projectSlug: secondProject.slug,
          runId: secondHitl.runId,
          hitlRequestId: secondHitl.hitlRequestId,
          kind: "human",
        }),
      ]),
    );

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      token_id: token.tokenId,
      project_id: null,
      result: "ok",
      status_code: 200,
      scope_used: "hitl:inbox:read",
      endpoint: "GET /api/v1/ext/hitl",
    });
  });

  it("hides HITL from projects outside the token owner's access", async () => {
    const ownerUserId = await seedUser("hitl-inbox-filter");
    const visibleProject = await seedProject(
      `ext-hitl-inbox-visible-${randomUUID().slice(0, 8)}`,
    );
    const hiddenProject = await seedProject(
      `ext-hitl-inbox-hidden-${randomUUID().slice(0, 8)}`,
    );

    await seedProjectMember(visibleProject.projectId, ownerUserId);

    const visibleHitl = await seedPendingHitl({
      ...visibleProject,
      title: "Visible HITL",
    });

    await seedPendingHitl({
      ...hiddenProject,
      title: "Hidden HITL",
    });

    const token = await issueGlobalUserToken(ownerUserId, ["*"]);
    const res = await GET(makeRequest(token.secret));

    expect(res.status).toBe(200);

    const body = await res.json();

    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      projectId: visibleProject.projectId,
      hitlRequestId: visibleHitl.hitlRequestId,
    });
  });

  it("projects each item to exactly the documented ExtHitlInboxItem shape", async () => {
    const ownerUserId = await seedUser("hitl-inbox-shape");
    const project = await seedProject(
      `ext-hitl-inbox-shape-${randomUUID().slice(0, 8)}`,
    );

    await seedProjectMember(project.projectId, ownerUserId);

    const hitl = await seedPendingHitl({
      ...project,
      title: "Shape probe task",
    });
    const token = await issueGlobalUserToken(ownerUserId, ["hitl:inbox:read"]);

    const res = await GET(makeRequest(token.secret));

    expect(res.status).toBe(200);

    const body = await res.json();

    // toEqual on a plain object is an EXACT-shape assertion: an extra key on
    // either side fails — the guard against web-internal inbox fields
    // (assignment/actor/agent/schema) leaking back into the ext payload.
    expect(body.items).toEqual([
      {
        projectId: project.projectId,
        projectSlug: project.slug,
        runId: hitl.runId,
        hitlRequestId: hitl.hitlRequestId,
        kind: "human",
        title: "Review deployment plan",
        createdAt: expect.any(String),
        answerState: "open",
      },
    ]);
    // `count` mirrors items.length (documented invariant) and createdAt is
    // a round-trippable ISO 8601 instant.
    expect(body.count).toBe(1);
    expect(new Date(body.items[0].createdAt).toISOString()).toBe(
      body.items[0].createdAt,
    );
  });

  it("rejects project-bound tokens because the inbox is user-wide", async () => {
    const project = await seedProject(
      `ext-hitl-inbox-project-token-${randomUUID().slice(0, 8)}`,
    );
    const token = await issueToken(
      {
        projectId: project.projectId,
        name: "Project Token",
        scopes: ["hitl:inbox:read" as never],
      },
      db,
    );

    const res = await GET(makeRequest(token.secret));

    expect(res.status).toBe(403);

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      token_id: token.tokenId,
      project_id: null,
      result: "error",
      status_code: 403,
      scope_used: "hitl:inbox:read",
    });
  });
});
