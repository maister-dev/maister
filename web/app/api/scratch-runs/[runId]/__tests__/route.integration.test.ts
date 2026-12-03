import type { ScratchDetail } from "@/lib/scratch-runs/dialog";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const userId = randomUUID();
let testDatabase: StartedPostgresTestDb;
let db: StartedPostgresTestDb["db"];
let GET: typeof import("@/app/api/scratch-runs/[runId]/route").GET;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(async () => ({
    id: userId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  })),
  requireProjectAction: vi.fn(async () => ({
    user: {
      id: userId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    role: "member",
  })),
}));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "scratch_hitl_read_test",
  });
  db = testDatabase.db;
  ({ GET } = await import("@/app/api/scratch-runs/[runId]/route"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

it("scratch GET exposes the saved public answer until delivery and never leaks the host intent", async () => {
  const projectId = randomUUID();
  const runId = randomUUID();
  const hitlRequestId = randomUUID();

  await db
    .insert(schema.users)
    .values({ id: userId, email: "scratch-operator@test.local" });
  await db.insert(schema.projects).values({
    id: projectId,
    taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
    slug: "scratch-stored-answer",
    name: "Scratch stored answer",
    repoPath: "/tmp/scratch-stored-answer",
    maisterYamlPath: "/tmp/scratch-stored-answer/maister.yaml",
  });
  await db.insert(schema.projectMembers).values({
    projectId,
    userId,
    role: "member",
  });
  await db.insert(schema.runs).values({
    id: runId,
    runKind: "scratch",
    projectId,
    createdByUserId: userId,
    flowVersion: "scratch",
    status: "NeedsInput",
  });
  await db.insert(schema.scratchRuns).values({
    runId,
    projectId,
    createdByUserId: userId,
    initialPrompt: "Do the thing",
    baseBranch: "main",
    baseCommit: "deadbeef",
    dialogStatus: "NeedsInput",
  });
  await db.insert(schema.hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "permission",
    kind: "permission",
    prompt: "Allow?",
    schema: {
      options: [{ optionId: "allow", label: "Allow" }],
      supervisorSessionId: "private-session",
    },
    response: {
      optionId: "allow",
      _delivery: { commandId: "private-command" },
    },
  });

  const read = async () =>
    GET(new Request(`http://localhost/api/scratch-runs/${runId}`), {
      params: Promise.resolve({ runId }),
    });
  const response = await read();

  expect(response.status).toBe(200);
  const body = await response.json();

  expect(body.pendingHitl).toMatchObject({
    answerState: "answer_stored",
    storedResponse: { optionId: "allow" },
  });
  expect(JSON.stringify(body.pendingHitl)).not.toContain("private-command");
  expect(JSON.stringify(body.pendingHitl)).not.toContain("private-session");

  await db
    .update(schema.hitlRequests)
    .set({ respondedAt: new Date() })
    .where(eq(schema.hitlRequests.id, hitlRequestId));
  expect((await (await read()).json()).pendingHitl).toBeNull();
});

it("pages scratch history in both directions and preserves current messages, attachments and dialog-wide hints", async () => {
  const userId = randomUUID();
  const projectId = randomUUID();
  const runId = randomUUID();

  await db
    .insert(schema.users)
    .values({ id: userId, email: "scratch-paging@test.local" });
  await db.insert(schema.projects).values({
    id: projectId,
    taskKey: "PGS",
    slug: "scratch-paging",
    name: "Scratch paging",
    repoPath: "/tmp/scratch-paging",
    maisterYamlPath: "/tmp/scratch-paging/maister.yaml",
  });
  await db.insert(schema.runs).values({
    id: runId,
    runKind: "scratch",
    projectId,
    flowVersion: "scratch",
    status: "Running",
  });
  await db.insert(schema.scratchRuns).values({
    runId,
    projectId,
    createdByUserId: userId,
    initialPrompt: "page",
    baseBranch: "main",
    baseCommit: "deadbeef",
    dialogStatus: "Running",
    visibility: "project",
  });
  const rows = Array.from({ length: 1000 }, (_, sequence) => ({
    id: randomUUID(),
    runId,
    sequence,
    role: sequence === 50 ? ("assistant" as const) : ("user" as const),
    content:
      sequence === 50
        ? "Which?\n1. Alpha\n2. Beta"
        : sequence === 78 || sequence === 999
          ? "\u00a0/clear\t"
          : "x".repeat(512),
    viaOperationId: sequence === 999 ? `scratch-ask:${randomUUID()}` : null,
  }));

  await db.insert(schema.scratchMessages).values(rows);
  await db.insert(schema.scratchAttachments).values(
    [null, rows[0]!.id, rows[950]!.id].map((messageId) => ({
      id: randomUUID(),
      runId,
      messageId,
      kind: "text_note" as const,
      value: "note",
    })),
  );
  async function read(
    query: string,
  ): Promise<{ payload: ScratchDetail; bytes: number }> {
    const res = await GET(
      new Request(`http://localhost/api/scratch-runs/${runId}${query}`),
      { params: Promise.resolve({ runId }) },
    );
    const body = await res.text();

    expect(res.status, body.slice(0, 300)).toBe(200);

    return {
      payload: JSON.parse(body) as ScratchDetail,
      bytes: Buffer.byteLength(body),
    };
  }
  const full = await read("");
  const latest = await read("?messageLimit=100");
  const hints = {
    latestClearSequence: 78,
    quickReplies: [
      { label: "Alpha", value: "Alpha" },
      { label: "Beta", value: "Beta" },
    ],
    activeAsk: null,
  };

  expect(full.payload.messages).toHaveLength(1000);
  expect(full.payload.messagePage).toBeUndefined();
  expect(latest.payload.messages).toEqual(full.payload.messages.slice(-100));
  expect(latest.payload.messages.at(-1)?.content).toBe("");
  expect(latest.payload.messagePage).toEqual({
    ...hints,
    nextBeforeSequence: 900,
    nextAfterSequence: null,
  });
  expect(latest.payload.attachments.map(({ messageId }) => messageId)).toEqual(
    expect.arrayContaining([null, rows[950]!.id]),
  );
  expect(latest.payload.attachments).toHaveLength(2);
  expect(latest.bytes).toBeLessThan(full.bytes);

  const earlier = await read("?messageLimit=100&beforeSequence=900");

  expect(earlier.payload.messages).toEqual(
    full.payload.messages.slice(800, 900),
  );
  expect(earlier.payload.messagePage).toEqual({
    ...hints,
    nextBeforeSequence: 800,
    nextAfterSequence: 899,
  });
  expect(earlier.payload.attachments.map(({ messageId }) => messageId)).toEqual(
    [null],
  );
  await db
    .update(schema.scratchMessages)
    .set({ content: "edited", delivery: "steered" })
    .where(eq(schema.scratchMessages.id, rows[950]!.id));
  const newer = await read("?messageLimit=100&afterSequence=899");

  expect(newer.payload.messages.map(({ id }) => id)).toEqual(
    latest.payload.messages.map(({ id }) => id),
  );
  expect(newer.payload.messages[50]).toMatchObject({
    content: "edited",
    delivery: "steered",
  });
  expect(newer.payload.messagePage).toEqual(latest.payload.messagePage);

  const first = await read("?messageLimit=1&beforeSequence=1");

  expect(first.payload.messages.map(({ sequence }) => sequence)).toEqual([0]);
  expect(first.payload.messagePage).toEqual({
    ...hints,
    nextBeforeSequence: null,
    nextAfterSequence: 0,
  });
  const forward = await read("?messageLimit=1&afterSequence=0");

  expect(forward.payload.messages.map(({ sequence }) => sequence)).toEqual([1]);
  expect(forward.payload.messagePage).toEqual({
    ...hints,
    nextBeforeSequence: 1,
    nextAfterSequence: 1,
  });
  const empty = await read("?messageLimit=1&beforeSequence=0");

  expect(empty.payload.messages).toEqual([]);
  expect(empty.payload.messagePage).toEqual({
    ...hints,
    nextBeforeSequence: null,
    nextAfterSequence: null,
  });
  expect(empty.payload.attachments.map(({ messageId }) => messageId)).toEqual([
    null,
  ]);
  const beyond = await read("?messageLimit=1&afterSequence=2147483647");

  expect(beyond.payload.messages).toEqual([]);
  expect(beyond.payload.messagePage).toEqual(empty.payload.messagePage);
  const fromEnd = await read("?messageLimit=1&beforeSequence=2147483647");

  expect(fromEnd.payload.messages.map(({ sequence }) => sequence)).toEqual([
    999,
  ]);
  expect(fromEnd.payload.messagePage?.nextAfterSequence).toBeNull();
});
