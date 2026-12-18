import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { issueOrchestratorRunToken } from "@/lib/agents/tokens";
import { projectMembers, projects, projectTokens, runs, users } from "@/lib/db/schema";
import { handleExt } from "@/lib/tokens/ext-handler";
import { issueToken } from "@/lib/tokens/issue";
import { verifyToken } from "@/lib/tokens/verify";
import { startMainPostgresTestDb, type StartedPostgresTestDb } from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
const projectId = randomUUID();
const ownerUserId = randomUUID();
const slug = "public-credentials";

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({ databaseName: "public_credentials" });
  const { db } = database;
  await db.insert(projects).values({
    id: projectId, slug, name: slug, taskKey: "PCT", repoPath: "/tmp/credentials",
    maisterYamlPath: "/tmp/credentials/maister.yaml",
  });
  await db.insert(users).values({
    id: ownerUserId, name: "Token Owner", role: "member", email: "owner@example.com",
    accountStatus: "active", passwordHash: "fixture",
  });
  await db.insert(projectMembers).values({ projectId, userId: ownerUserId, role: "viewer" });
}, 180_000);

afterAll(async () => { await database?.stop(); });

function probe(secret: string, scope: string): Promise<NextResponse> {
  const endpoint = "/api/v1/ext/projects/public-credentials/tasks";
  return handleExt(new Request("http://localhost" + endpoint, {
    headers: { authorization: "Bearer " + secret },
  }), {
    endpoint, method: "GET", slug, scopeLabel: "tasks:read",
    publicCredentials: ["P", "U", "S"],
    resolveScopeLabel: async () => scope,
  }, async () => NextResponse.json({ accepted: true }));
}

it("IT-EDGE-EXTM-04 denies verified runtime rows and accepts a service token only while live", async () => {
  const { db } = database;
  const runId = randomUUID();
  await db.insert(runs).values({ id: runId, projectId, runKind: "flow", flowVersion: "v1", status: "Running" });
  const machine = await issueOrchestratorRunToken({ projectId, runId, db });
  expect((await verifyToken(machine.secret, db)).boundRunId).toBe(runId);
  expect((await probe(machine.secret, "tasks:read")).status).toBe(403);
  const token = await issueToken({ projectId, name: "integration", scopes: ["tasks:read"] }, db);
  expect((await verifyToken(token.secret, db)).publicCredential).toBe("S");
  expect((await probe(token.secret, "tasks:read")).status).toBe(200);
  await db.update(projectTokens).set({ revoked_at: new Date() }).where(eq(projectTokens.id, token.tokenId));
  expect((await probe(token.secret, "tasks:read")).status).toBe(401);
});

it.each(["P", "U"] as const)("IT-EDGE-EXTM-04 enforces the resolved action for %s", async (actor) => {
  const { db } = database;
  const token = await issueToken({
    projectId: actor === "P" ? null : projectId, name: "client", tokenKind: "user", ownerUserId,
    scopes: ["tasks:read", "tasks:update", "agents:trigger"],
  }, db);
  const setRole = (role: "viewer" | "member") =>
    db.update(projectMembers).set({ role }).where(eq(projectMembers.userId, ownerUserId));
  await setRole("member");
  expect((await probe(token.secret, "tasks:update")).status).toBe(200);
  await setRole("viewer");
  expect((await probe(token.secret, "tasks:read")).status).toBe(200);
  for (const scope of ["tasks:update", "agents:trigger"]) {
    expect((await probe(token.secret, scope)).status).toBe(404);
  }
  expect((await verifyToken(token.secret, db)).publicCredential).toBe(actor);
});
