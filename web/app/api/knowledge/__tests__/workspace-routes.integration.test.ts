import type { SessionUser } from "@/lib/authz";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  GET as listMemory,
  POST as createMemory,
} from "@/app/api/librarian/memory/route";
import { GET as memoryFolders } from "@/app/api/librarian/memory/folders/route";
import { GET as memoryConnections } from "@/app/api/librarian/memory/[itemId]/connections/route";
import { POST as previewTask } from "@/app/api/runs/[runId]/lessons/preview/route";
import { POST as submitTask } from "@/app/api/runs/[runId]/lessons/submit/route";
import { POST as previewProjectScratch } from "@/app/api/scratch-runs/[runId]/lessons/preview/route";
import { POST as submitProjectScratch } from "@/app/api/scratch-runs/[runId]/lessons/submit/route";
import { POST as previewPersonalScratch } from "@/app/api/scratch-runs/[runId]/personal-lessons/preview/route";
import { POST as submitPersonalScratch } from "@/app/api/scratch-runs/[runId]/personal-lessons/submit/route";
import { signCursorPayload } from "@/lib/keyset-cursor";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let session: SessionUser;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => session,
}));

async function seedSession(): Promise<SessionUser> {
  const id = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
    [id, `${id}@example.test`],
  );

  return {
    id,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
}

function request(
  path: string,
  body?: unknown,
  origin: string | null = "http://localhost",
): NextRequest {
  return new NextRequest(
    `http://localhost${path}`,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(origin === null ? {} : { origin }),
          },
          body: JSON.stringify(body),
        },
  );
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-route-test-signing-secret");
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "workspace_routes",
  });
  session = await seedSession();
});

afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
});

it("maps lesson source concealment and stale submission consistently at all six session routes", async () => {
  const runId = randomUUID();
  const context = { params: Promise.resolve({ runId }) };
  const scratch = `/api/scratch-runs/${runId}`;
  const task = `/api/runs/${runId}`;
  const selection = { messageId: "selected-message" };
  const candidateId = "b".repeat(64);
  const expired = { runId, userId: session.id, keys: [candidateId] };
  const submit = {
    idempotencyKey: "stale-preview-1",
    selected: [{ candidateId }],
  };
  const projectToken = (scratchSelection?: typeof selection) =>
    signCursorPayload("maister.lesson-preview.project.v1", {
      ...expired,
      versions: [1],
      until: 0,
      ...(scratchSelection && { scratch: scratchSelection }),
    });
  const responses = await Promise.all([
    previewTask(request(`${task}/lessons/preview`, {}), context),
    previewProjectScratch(
      request(`${scratch}/lessons/preview`, selection),
      context,
    ),
    previewPersonalScratch(
      request(`${scratch}/personal-lessons/preview`, selection),
      context,
    ),
    submitTask(
      request(`${task}/lessons/submit`, {
        ...submit,
        previewToken: projectToken(),
      }),
      context,
    ),
    submitProjectScratch(
      request(`${scratch}/lessons/submit`, {
        ...submit,
        previewToken: projectToken(selection),
      }),
      context,
    ),
    submitPersonalScratch(
      request(`${scratch}/personal-lessons/submit`, {
        ...submit,
        previewToken: signCursorPayload("maister.private-scratch-lesson.v1", {
          ...expired,
          expiration: 0,
        }),
      }),
      context,
    ),
  ]);

  expect(responses.map((response) => response.status)).toEqual([
    409, 404, 404, 409, 409, 409,
  ]);
  for (const response of responses)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(
    await Promise.all(
      responses.map(
        async (response) => (await response.json()).details?.reason,
      ),
    ),
  ).toEqual([
    "lesson_source_ineligible",
    "run_unavailable",
    "run_unavailable",
    "stale_lesson_preview",
    "stale_lesson_preview",
    "stale_lesson_preview",
  ]);
  const tooLarge = await previewPersonalScratch(
    request(`${scratch}/personal-lessons/preview`, {
      messageId: "x".repeat(262144),
    }),
    context,
  );

  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.json()).toMatchObject({
    code: "CONFIG",
    details: { reason: "knowledge_body_too_large" },
  });

  // Same-origin CSRF check on task-run lessons routes precedes DB lookups.
  for (const badOrigin of [null, "https://foreign.example"]) {
    const previewDenied = await previewTask(
      request(`${task}/lessons/preview`, {}, badOrigin),
      context,
    );
    const submitDenied = await submitTask(
      request(
        `${task}/lessons/submit`,
        { ...submit, previewToken: projectToken() },
        badOrigin,
      ),
      context,
    );

    expect(previewDenied.status).toBe(403);
    expect(submitDenied.status).toBe(403);
  }
});

it("browses owned pages and conceals their connections from another signed-in user", async () => {
  const root = "/api/librarian/memory";
  const created = await createMemory(
    request(root, {
      kind: "preference",
      scope: "general",
      title: "Review format",
      path: "Review/Format",
      content: "Use one checklist.",
    }),
  );

  expect(created.status).toBe(201);
  const { itemId } = await created.json();
  const connections = `${root}/${itemId}/connections`;
  const context = { params: Promise.resolve({ itemId }) };
  const [folders, search, links] = await Promise.all([
    memoryFolders(request(`${root}/folders`)),
    listMemory(request(`${root}?view=pages`)),
    memoryConnections(request(connections), context),
  ]);

  expect(await folders.json()).toMatchObject({ folders: [{ path: "Review" }] });
  expect(await search.json()).toMatchObject({
    items: [{ ref: { id: itemId } }],
  });
  expect(links.status).toBe(200);
  expect(
    (await listMemory(request(`${root}?view=pages&limit=-1`))).status,
  ).toBe(422);
  expect(
    (
      await createMemory(
        request(root, {
          kind: "preference",
          scope: "general",
          title: "Review format copy",
          path: "Review/Format",
          content: "Use another checklist.",
        }),
      )
    ).status,
  ).toBe(409);

  session = await seedSession();
  expect((await memoryConnections(request(connections), context)).status).toBe(
    404,
  );
  expect(
    await (await memoryFolders(request(`${root}/folders`))).json(),
  ).toMatchObject({ folders: [] });
});
