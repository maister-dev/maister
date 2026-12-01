import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { hitlRequests, projectMembers, projects, tasks } from "@/lib/db/schema";
import { issueToken } from "@/lib/tokens/issue";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let db: Db;
let database: StartedPostgresTestDb;
let GET_LOOKUP: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]/route").GET;
let POST_RESPONSE: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route").POST;
let GET_HITL: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/route").GET;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/auth", () => ({ auth: async () => null }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "ext_hitl_lookup_test",
  });
  db = database.db as Db;
  ({ GET: GET_LOOKUP } =
    await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]/route"));
  ({ POST: POST_RESPONSE } =
    await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route"));
  ({ GET: GET_HITL } = await import("@/app/api/v1/ext/runs/[runId]/hitl/route"));
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

it("R1-03 resolves a lookup on the exact Run question under live personal-token access", async () => {
  const projectId = await seedProject(database.db);
  const user = await seedActiveUser(database.db);

  await db
    .insert(projectMembers)
    .values({ projectId, userId: user, role: "member" });
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "NeedsInput",
  });
  const hitlRequestId = randomUUID();
  const token = await issueToken(
    {
      projectId: null,
      ownerUserId: user,
      name: "Lookup reader",
      tokenKind: "user",
      scopes: ["hitl:read"],
    },
    db,
  );
  const questionId = "language";

  await db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "ask",
    kind: "form",
    prompt: "Choose a language",
    schema: {
      structuredAsk: {
        kind: "structured_ask",
        version: 1,
        sections: [
          {
            title: "Localization",
            questions: [
              {
                id: questionId,
                type: "lookup",
                label: "Language",
                required: true,
                mode: "single",
                source: {
                  kind: "static",
                  options: [
                    { id: "en", label: "English" },
                    { id: "ru", label: "Russian" },
                  ],
                },
              },
            ],
          },
        ],
      },
    },
  });

  const read = (q: string, cursor?: string) => {
    const url = new URL(
      `http://localhost/api/v1/ext/runs/${runId}/hitl/${hitlRequestId}/lookup/${questionId}`,
    );

    url.searchParams.set("q", q);
    url.searchParams.set("limit", "1");
    if (cursor) url.searchParams.set("cursor", cursor);
    const req = new NextRequest(url, {
      headers: { authorization: `Bearer ${token.secret}` },
    });

    return GET_LOOKUP(req, {
      params: Promise.resolve({ runId, hitlRequestId, questionId }),
    });
  };
  const first = await read("");

  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("private, no-store");
  const page = await first.json();

  expect(page.items).toEqual([{ id: "en", label: "English" }]);
  expect(page.nextCursor).toEqual(expect.any(String));
  expect(await (await read("", page.nextCursor)).json()).toEqual({
    items: [{ id: "ru", label: "Russian" }],
    nextCursor: null,
  });
  expect((await read("Russian", page.nextCursor)).status).toBe(400);
  await db.delete(projectMembers).where(eq(projectMembers.userId, user));
  const denied = await read("");

  expect([403, 404]).toContain(denied.status);
  expect(await denied.text()).not.toContain("English");
});

it("R1-03 refuses a real but cross-project task as a lookup answer without claiming the request", async () => {
  const projectId = await seedProject(database.db);
  const otherProjectId = await seedProject(database.db);
  const user = await seedActiveUser(database.db);

  await db
    .insert(projectMembers)
    .values({ projectId, userId: user, role: "member" });
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "NeedsInput",
  });
  const hitlRequestId = randomUUID();
  const taskId = randomUUID();
  const visibleTaskId = randomUUID();
  await db.insert(tasks).values({ id: visibleTaskId, projectId, number: 1, title: "Release task", prompt: "Help with rollout" });
  const [visibleProject] = await db.select({ key: projects.taskKey }).from(projects).where(eq(projects.id, projectId));
  const [hiddenProject] = await db.select({ key: projects.taskKey }).from(projects).where(eq(projects.id, otherProjectId));
  const visibleReference = { kind: "task", key: visibleProject.key + "-1" };
  const hiddenReference = { kind: "task", key: hiddenProject.key + "-1" };

  await db.insert(tasks).values({
    id: taskId,
    projectId: otherProjectId,
    number: 1,
    title: "Other task",
    prompt: "Other work",
  });
  const token = await issueToken(
    {
      projectId: null,
      ownerUserId: user,
      name: "Lookup answerer",
      tokenKind: "user",
    scopes: ["hitl:read", "hitl:respond:human", "tasks:read"],
    },
    db,
  );

  await db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "ask",
    kind: "form",
    prompt: "Choose the task",
    schema: {
      structuredAsk: {
        kind: "structured_ask",
        version: 1,
        contextRefs: [visibleReference, hiddenReference],
        sections: [
          {
            title: "Delivery",
            questions: [
              {
                id: "task",
                label: "Task",
                type: "lookup",
                mode: "single",
                required: true,
                recommended: visibleTaskId,
                source: { kind: "server", catalog: "tasks" },
              },
            ],
          },
        ],
      },
    },
  });
  const url = `http://localhost/api/v1/ext/runs/${runId}/hitl`;
  const auth = { authorization: "Bearer " + token.secret };
  const listed = await GET_HITL(new NextRequest(url, { headers: auth }), { params: Promise.resolve({ runId }) });
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({
    hitl: [{ hitlRequestId, structuredAsk: {
      contextRefs: [visibleReference],
      sections: [{ questions: [{ id: "task", recommended: visibleTaskId }] }],
    } }],
  });
  const found = await GET_LOOKUP(new NextRequest(url + "/" + hitlRequestId + "/lookup/task?q=Release", { headers: auth }), {
    params: Promise.resolve({ runId, hitlRequestId, questionId: "task" }),
  });
  expect(await found.json()).toEqual({ items: [{ id: visibleTaskId, label: "Release task" }], nextCursor: null });
  const request = new NextRequest(
    `http://localhost/api/v1/ext/runs/${runId}/hitl/${hitlRequestId}/respond`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ response: { answers: { task: taskId } } }),
    },
  );
  const response = await POST_RESPONSE(request, {
    params: Promise.resolve({ runId, hitlRequestId }),
  });

  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({
    code: "NEEDS_INPUT",
    details: { reason: "structured_ask_option_unavailable" },
  });
  const [row] = await db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, hitlRequestId));

  expect(row).toMatchObject({
    response: null,
    answerAttribution: null,
    respondedAt: null,
  });
});
