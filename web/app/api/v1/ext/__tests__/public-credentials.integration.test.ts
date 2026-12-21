import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { issueOrchestratorRunToken } from "@/lib/agents/tokens";
import {
  projectMembers,
  projects,
  projectTokens,
  runs,
  users,
} from "@/lib/db/schema";
import { handleExt } from "@/lib/tokens/ext-handler";
import { issueToken } from "@/lib/tokens/issue";
import { verifyToken } from "@/lib/tokens/verify";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
const projectId = randomUUID();
const ownerUserId = randomUUID();
const slug = "public-credentials";

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "public_credentials",
  });
  const { db } = database;

  await db.insert(projects).values({
    id: projectId,
    slug,
    name: slug,
    taskKey: "PCT",
    repoPath: "/tmp/credentials",
    maisterYamlPath: "/tmp/credentials/maister.yaml",
  });
  await db.insert(users).values({
    id: ownerUserId,
    name: "Token Owner",
    role: "member",
    email: "owner@example.com",
    accountStatus: "active",
    passwordHash: "fixture",
  });
  await db
    .insert(projectMembers)
    .values({ projectId, userId: ownerUserId, role: "viewer" });
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

function probe(secret: string, scope: string): Promise<NextResponse> {
  const endpoint = "/api/v1/ext/projects/public-credentials/tasks";

  return handleExt(
    new Request("http://localhost" + endpoint, {
      headers: { authorization: "Bearer " + secret },
    }),
    {
      endpoint,
      method: "GET",
      slug,
      scopeLabel: "tasks:read",
      publicCredentials: ["P", "U", "S"],
      resolveScopeLabel: async () => scope,
    },
    async () => NextResponse.json({ accepted: true }),
  );
}

it("IT-EDGE-EXTM-04 denies verified runtime rows and accepts a service token only while live", async () => {
  const { db } = database;
  const runId = randomUUID();

  await db.insert(runs).values({
    id: runId,
    projectId,
    runKind: "flow",
    flowVersion: "v1",
    status: "Running",
  });
  const machine = await issueOrchestratorRunToken({ projectId, runId, db });

  expect((await verifyToken(machine.secret, db)).boundRunId).toBe(runId);
  expect((await probe(machine.secret, "tasks:read")).status).toBe(403);
  const token = await issueToken(
    { projectId, name: "integration", scopes: ["tasks:read"] },
    db,
  );

  expect((await verifyToken(token.secret, db)).publicCredential).toBe("S");
  expect((await probe(token.secret, "tasks:read")).status).toBe(200);
  await db
    .update(projectTokens)
    .set({ revoked_at: new Date() })
    .where(eq(projectTokens.id, token.tokenId));
  expect((await probe(token.secret, "tasks:read")).status).toBe(401);
});

it.each(["P", "U"] as const)(
  "IT-EDGE-EXTM-04 enforces the resolved action for %s",
  async (actor) => {
    const { db } = database;
    const token = await issueToken(
      {
        projectId: actor === "P" ? null : projectId,
        name: "client",
        tokenKind: "user",
        ownerUserId,
        scopes: ["tasks:read", "tasks:update", "agents:trigger"],
      },
      db,
    );
    const setRole = (role: "viewer" | "member") =>
      db
        .update(projectMembers)
        .set({ role })
        .where(eq(projectMembers.userId, ownerUserId));

    await setRole("member");
    expect((await probe(token.secret, "tasks:update")).status).toBe(200);
    await setRole("viewer");
    expect((await probe(token.secret, "tasks:read")).status).toBe(200);
    for (const scope of ["tasks:update", "agents:trigger"]) {
      expect((await probe(token.secret, scope)).status).toBe(404);
    }
    expect((await verifyToken(token.secret, db)).publicCredential).toBe(actor);
  },
);

it("enforces live U-token project_members RBAC without x-maister-mcp-profile and blocks archived-project gate reports", async () => {
  const { db } = database;
  const { GET: listTasks } =
    await import("@/app/api/v1/ext/projects/[slug]/tasks/route");
  const { POST: reportGate } =
    await import("@/app/api/v1/ext/runs/[runId]/gates/[gateId]/report/route");
  const { gateResults, nodeAttempts } = await import("@/lib/db/schema");
  const uToken = await issueToken(
    {
      projectId,
      name: "u-live-rbac",
      tokenKind: "user",
      ownerUserId,
      scopes: ["tasks:read", "tasks:update", "gates:report"],
    },
    db,
  );
  const runId = randomUUID();
  const nodeAttemptId = randomUUID();
  const gateId = randomUUID();

  await db.insert(runs).values({
    id: runId,
    projectId,
    runKind: "flow",
    flowVersion: "v1",
    status: "Running",
  });
  await db.insert(nodeAttempts).values({
    id: nodeAttemptId,
    runId,
    nodeId: "n1",
    nodeType: "ai_coding",
    attempt: 1,
    status: "Running",
  });
  await db.insert(gateResults).values({
    id: gateId,
    runId,
    nodeAttemptId,
    gateId: "ci",
    kind: "external_check",
    status: "pending",
  });

  // 0. Positive control: active member U-token succeeds with 200 on reportGate
  await db
    .update(projectMembers)
    .set({ role: "member" })
    .where(eq(projectMembers.userId, ownerUserId));
  const memberGate = await reportGate(
    new NextRequest(
      `http://localhost/api/v1/ext/runs/${runId}/gates/ci/report`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + uToken.secret,
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "passed" }),
      },
    ),
    { params: Promise.resolve({ runId, gateId: "ci" }) },
  );

  expect(memberGate.status, await memberGate.clone().text()).toBe(200);

  // 1. Demoted to viewer -> gates:report refused even without x-maister-mcp-profile
  await db
    .update(projectMembers)
    .set({ role: "viewer" })
    .where(eq(projectMembers.userId, ownerUserId));
  const viewerGate = await reportGate(
    new NextRequest(
      `http://localhost/api/v1/ext/runs/${runId}/gates/ci/report`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + uToken.secret,
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "passed" }),
      },
    ),
    { params: Promise.resolve({ runId, gateId: "ci" }) },
  );

  expect(viewerGate.status).toBe(404);

  // 2. Removed from project_members -> tasks:read refused even without x-maister-mcp-profile
  await db.delete(projectMembers).where(eq(projectMembers.userId, ownerUserId));
  const removedTasks = await listTasks(
    new NextRequest(`http://localhost/api/v1/ext/projects/${slug}/tasks`, {
      headers: { authorization: "Bearer " + uToken.secret },
    }),
    { params: Promise.resolve({ slug }) },
  );

  expect(removedTasks.status).toBe(404);

  // 3. Restored as member, project archived -> run-addressed mutations (gates:report & stop) refused
  await db
    .insert(projectMembers)
    .values({ projectId, userId: ownerUserId, role: "member" });
  const { POST: stopRun } =
    await import("@/app/api/v1/ext/runs/[runId]/stop/route");

  await db
    .update(projects)
    .set({ archivedAt: new Date() })
    .where(eq(projects.id, projectId));
  try {
    const archivedGate = await reportGate(
      new NextRequest(
        `http://localhost/api/v1/ext/runs/${runId}/gates/ci/report`,
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + uToken.secret,
            "content-type": "application/json",
          },
          body: JSON.stringify({ status: "passed" }),
        },
      ),
      { params: Promise.resolve({ runId, gateId: "ci" }) },
    );

    expect(archivedGate.status).toBe(404);

    const archivedStop = await stopRun(
      new NextRequest(`http://localhost/api/v1/ext/runs/${runId}/stop`, {
        method: "POST",
        headers: {
          authorization: "Bearer " + uToken.secret,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ runId }) },
    );

    expect(archivedStop.status).toBe(404);
  } finally {
    await db
      .update(projects)
      .set({ archivedAt: null })
      .where(eq(projects.id, projectId));
    await db
      .update(projectMembers)
      .set({ role: "viewer" })
      .where(eq(projectMembers.userId, ownerUserId));
  }
});
