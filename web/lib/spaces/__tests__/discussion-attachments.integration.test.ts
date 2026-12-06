import type { SessionUser } from "@/lib/authz";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { PromptContentBlock } from "../../../../runtime/prompt-content";
import type { SpaceDb } from "../access";

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  spaceDiscussionMessages,
  spaceDiscussionTurns,
  spaceIdempotencyRecords,
  spaceMembers,
} from "@/lib/db/schema";
import {
  listSpaceDiscussionMessages,
} from "@/lib/spaces/conversations";
import * as scopedTurns from "@/lib/spaces/scoped-turns";
import { createSpace } from "@/lib/spaces/store";
import { POST as postSpaceDiscussion } from "@/app/api/space-discussions/route";
import { POST as postSpaceMessage } from "@/app/api/space-discussions/[discussionId]/messages/route";
import { GET as getSpaceAttachment } from "@/app/api/space-discussions/[discussionId]/attachments/[attachmentId]/route";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  seedActiveUser,
  seedLibrarianPlatform,
} from "@/test-support/librarian-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let mockedSessionUser: SessionUser | null = null;
let fake: FakeExecutionHost;
let hosts: ExecutionHosts;
let capturedBlocks: Array<readonly PromptContentBlock[] | undefined> = [];

const { realDispatchRef } = vi.hoisted(() => ({
  realDispatchRef: {
    fn: null as
      | typeof import("@/lib/spaces/scoped-turns").dispatchSpaceDiscussionTurn
      | null,
  },
}));

vi.mock("@/lib/spaces/scoped-turns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/spaces/scoped-turns")>();
  realDispatchRef.fn = actual.dispatchSpaceDiscussionTurn;
  return {
    ...actual,
    // Route fire-and-forget dispatch is a no-op; tests invoke realDispatchRef.fn explicitly with fake hosts.
    dispatchSpaceDiscussionTurn: vi.fn(async () => undefined),
  };
});

vi.mock("@/lib/db/client", () => ({
  getDb: () => database.db,
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();
  return {
    ...actual,
    requireActiveSession: vi.fn(async () => {
      if (!mockedSessionUser) {
        const { MaisterError } = await import("@/lib/errors");
        throw new MaisterError("UNAUTHENTICATED", "Not signed in");
      }
      return mockedSessionUser;
    }),
  };
});

async function makePngFile(name: string, r: number): Promise<File> {
  const buf = await sharp({
    create: { width: 12, height: 12, channels: 4, background: { r, g: 110, b: 80, alpha: 1 } },
  })
    .png()
    .toBuffer();
  return new File([new Uint8Array(buf)], name, { type: "image/png" });
}

function makeMultipart(
  url: string,
  payload: Record<string, unknown>,
  files: File[],
  idempotencyKey: string,
  headers: Record<string, string> = { origin: "http://localhost:3000" },
): NextRequest {
  const form = new FormData();
  form.set("payload", JSON.stringify(payload));
  for (const f of files) form.append("files", f);
  return new NextRequest(url, {
    method: "POST",
    headers: {
      ...headers,
      "idempotency-key": idempotencyKey,
    },
    body: form,
  });
}

function sessionOf(id: string, role: "member" | "admin" = "member"): SessionUser {
  return {
    id,
    email: `${id}@example.test`,
    name: `User ${id.slice(0, 6)}`,
    role,
    accountStatus: "active",
    mustChangePassword: false,
  } as SessionUser;
}

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "space_discussion_attachments",
  });
  fake = createFakeExecutionHost();
  ({ hosts } = await fakeExecutionHosts(database.db as unknown as ExecutionDb, { fake }));
  await seedLibrarianPlatform(database.db);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

beforeEach(() => {
  capturedBlocks = [];
  fake.setPromptBehavior(async (ctx) => {
    capturedBlocks.push(ctx.envelope.payload.contentBlocks);
    return { stopReason: "end_turn", meta: null };
  });
  fake.setStreamEvents([
    {
      type: "session.update",
      sessionId: "fake",
      monotonicId: 1,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Analyzed space image." },
      },
    },
  ]);
});

describe("Space Discussions clipboard image attachments", () => {
  it("IT-CLIP-10 distinguishes empty thread vs image-only initial message, delivers ACP contentBlocks, and re-materializes on turn retry", async () => {
    const ownerId = await seedActiveUser(database.db);
    const owner = sessionOf(ownerId, "member");
    mockedSessionUser = owner;
    const db = database.db as unknown as SpaceDb;

    const space = await createSpace(db, owner, `space-img-${randomUUID().slice(0, 8)}`, {
      slug: `img-space-${randomUUID().slice(0, 8)}`,
      name: "Image Space",
    });

    // 1. Empty thread (no initialMessage, no files) -> message is null
    const emptyRes = await postSpaceDiscussion(
      new NextRequest("http://localhost:3000/api/space-discussions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `empty-${randomUUID()}`,
        },
        body: JSON.stringify({
          scopeKind: "space",
          spaceId: space.id,
          title: "Empty thread",
        }),
      }),
    );
    expect(emptyRes.status).toBe(201);
    const emptyJson = await emptyRes.json();
    expect(emptyJson.message).toBeNull();
    expect(emptyJson.turn).toBeNull();

    // 2. Image-only initial message (no initialMessage text, 1 PNG) -> hasAttachments=true, turn queued
    const png1 = await makePngFile("initial.png", 180);
    const initRes = await postSpaceDiscussion(
      makeMultipart(
        "http://localhost:3000/api/space-discussions",
        { scopeKind: "space", spaceId: space.id },
        [png1],
        `init-${randomUUID()}`,
      ),
    );
    expect(initRes.status).toBe(201);
    const initJson = await initRes.json();
    expect(initJson.message).not.toBeNull();
    expect(initJson.message.body).toBe("");
    expect(initJson.message.attachments).toHaveLength(1);
    expect(initJson.turn?.turnId).toBeTruthy();

    // Dispatch turn 1 explicitly with fake hosts and assert runtime_object block delivered
    await realDispatchRef.fn!(db, initJson.turn.turnId, { hosts });
    expect(capturedBlocks.length).toBeGreaterThanOrEqual(1);
    expect(
      (capturedBlocks[0] ?? []).some(
        (b) => b.type === "runtime_object" && b.mimeType === "image/png",
      ),
    ).toBe(true);

    // 3. Follow-up image-only message with invokeLibrarian: false -> persists without turn
    const png2 = await makePngFile("note.png", 60);
    const noteRes = await postSpaceMessage(
      makeMultipart(
        `http://localhost:3000/api/space-discussions/${initJson.discussion.id}/messages`,
        {
          expectedScopeGeneration: initJson.discussion.scopeGeneration,
          body: "",
          invokeLibrarian: false,
        },
        [png2],
        `note-${randomUUID()}`,
      ),
      { params: Promise.resolve({ discussionId: initJson.discussion.id }) },
    );
    expect(noteRes.status).toBe(202);
    const noteJson = await noteRes.json();
    expect(noteJson.turn).toBeNull();
    expect(noteJson.message.attachments).toHaveLength(1);

    // 4. Mark turn 1 failed -> actOnSpaceDiscussionTurn("retry") -> new turn re-materializes same image onto new runId
    await database.db
      .update(spaceDiscussionTurns)
      .set({ status: "failed", errorReason: "synthetic_retry_test" })
      .where(eq(spaceDiscussionTurns.id, initJson.turn.turnId));

    const beforeRetryCount = capturedBlocks.length;
    let retryDispatch: Promise<unknown> | null = null;
    const retried = await scopedTurns.actOnSpaceDiscussionTurn(
      db,
      owner,
      initJson.discussion.id,
      initJson.turn.turnId,
      `retry-${randomUUID()}`,
      {
        action: "retry",
        expectedAttemptId: initJson.turn.turnId,
        expectedStatus: "failed",
      },
      {
        hosts,
        dispatch: (turnId) => {
          retryDispatch = realDispatchRef.fn!(db, turnId, { hosts });
        },
      },
    );
    expect(retried.turnId).not.toBe(initJson.turn.turnId);
    await retryDispatch;
    expect(capturedBlocks.length).toBe(beforeRetryCount + 1);
    expect(
      (capturedBlocks.at(-1) ?? []).some(
        (b) => b.type === "runtime_object" && b.mimeType === "image/png",
      ),
    ).toBe(true);
  });

  it("IT-EDGE-CLIP-03 rejects Idempotency-Key and >7d clientMessageId fallback attachment-digest mismatches with 409", async () => {
    const ownerId = await seedActiveUser(database.db);
    const owner = sessionOf(ownerId, "member");
    mockedSessionUser = owner;
    const db = database.db as unknown as SpaceDb;

    const space = await createSpace(db, owner, `space-idem-${randomUUID().slice(0, 8)}`, {
      slug: `idem-space-${randomUUID().slice(0, 8)}`,
      name: "Idem Space",
    });
    const discRes = await postSpaceDiscussion(
      new NextRequest("http://localhost:3000/api/space-discussions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `create-${randomUUID()}`,
        },
        body: JSON.stringify({
          scopeKind: "space",
          spaceId: space.id,
          title: "Idem thread",
        }),
      }),
    );
    const discJson = await discRes.json();
    const discId = discJson.discussion.id as string;

    const pngA = await makePngFile("a.png", 30);
    const pngB = await makePngFile("b.png", 220);
    const idemKey = `msg-idem-${randomUUID()}`;
    const clientMsgId = `client-${randomUUID()}`;

    const first = await postSpaceMessage(
      makeMultipart(
        `http://localhost:3000/api/space-discussions/${discId}/messages`,
        {
          expectedScopeGeneration: 1,
          body: "same text",
          clientMessageId: clientMsgId,
          invokeLibrarian: false,
        },
        [pngA],
        idemKey,
      ),
      { params: Promise.resolve({ discussionId: discId }) },
    );
    expect(first.status).toBe(202);

    // Same Idempotency-Key + same image -> 202 replay
    const replay = await postSpaceMessage(
      makeMultipart(
        `http://localhost:3000/api/space-discussions/${discId}/messages`,
        {
          expectedScopeGeneration: 1,
          body: "same text",
          clientMessageId: clientMsgId,
          invokeLibrarian: false,
        },
        [pngA],
        idemKey,
      ),
      { params: Promise.resolve({ discussionId: discId }) },
    );
    expect(replay.status).toBe(202);

    // Same Idempotency-Key + different image -> 409 CONFLICT
    const idemConflict = await postSpaceMessage(
      makeMultipart(
        `http://localhost:3000/api/space-discussions/${discId}/messages`,
        {
          expectedScopeGeneration: 1,
          body: "same text",
          clientMessageId: clientMsgId,
          invokeLibrarian: false,
        },
        [pngB],
        idemKey,
      ),
      { params: Promise.resolve({ discussionId: discId }) },
    );
    expect(idemConflict.status).toBe(409);

    // Simulate >7d expiry of space_idempotency_records, then send same clientMessageId with different image & new Idempotency-Key -> 409
    await database.db
      .delete(spaceIdempotencyRecords)
      .where(eq(spaceIdempotencyRecords.resourceId, `msg:${discId}`));

    const expiredConflict = await postSpaceMessage(
      makeMultipart(
        `http://localhost:3000/api/space-discussions/${discId}/messages`,
        {
          expectedScopeGeneration: 1,
          body: "same text",
          clientMessageId: clientMsgId,
          invokeLibrarian: false,
        },
        [pngB],
        `new-idem-${randomUUID()}`,
      ),
      { params: Promise.resolve({ discussionId: discId }) },
    );
    expect(expiredConflict.status).toBe(409);
  });

  it("IT-EDGE-CLIP-04 enforces Space preview 404 for non-member global admin, restrictedOnBind non-owner, and visibilityRefs anyInaccessible", async () => {
    const ownerId = await seedActiveUser(database.db);
    const memberId = await seedActiveUser(database.db);
    const nonMemberAdminId = await seedActiveUser(database.db, { role: "admin" });
    const owner = sessionOf(ownerId, "member");
    const member = sessionOf(memberId, "member");
    const nonMemberAdmin = sessionOf(nonMemberAdminId, "admin");
    const db = database.db as unknown as SpaceDb;

    const space = await createSpace(db, owner, `space-auth-${randomUUID().slice(0, 8)}`, {
      slug: `auth-space-${randomUUID().slice(0, 8)}`,
      name: "Auth Space",
    });
    await database.db.insert(spaceMembers).values({
      spaceId: space.id,
      userId: memberId,
      role: "contributor",
      addedByUserId: ownerId,
    });

    mockedSessionUser = owner;
    const discRes = await postSpaceDiscussion(
      new NextRequest("http://localhost:3000/api/space-discussions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `auth-create-${randomUUID()}`,
        },
        body: JSON.stringify({
          scopeKind: "space",
          spaceId: space.id,
          title: "Restricted thread",
        }),
      }),
    );
    const discId = (await discRes.json()).discussion.id as string;

    const png = await makePngFile("secret.png", 120);
    const msgRes = await postSpaceMessage(
      makeMultipart(
        `http://localhost:3000/api/space-discussions/${discId}/messages`,
        {
          expectedScopeGeneration: 1,
          body: "attached image",
          invokeLibrarian: false,
        },
        [png],
        `auth-msg-${randomUUID()}`,
      ),
      { params: Promise.resolve({ discussionId: discId }) },
    );
    const msgJson = await msgRes.json();
    const msgId = msgJson.message.id as string;
    const attId = msgJson.message.attachments[0].id as string;

    // Authorized member gets 200
    mockedSessionUser = member;
    const memberOk = await getSpaceAttachment(
      new NextRequest(`http://localhost:3000/api/space-discussions/${discId}/attachments/${attId}`),
      { params: Promise.resolve({ discussionId: discId, attachmentId: attId }) },
    );
    expect(memberOk.status).toBe(200);
    expect(memberOk.headers.get("content-type")).toBe("image/png");

    // (a) Non-member global admin gets 404
    mockedSessionUser = nonMemberAdmin;
    const adminBlocked = await getSpaceAttachment(
      new NextRequest(`http://localhost:3000/api/space-discussions/${discId}/attachments/${attId}`),
      { params: Promise.resolve({ discussionId: discId, attachmentId: attId }) },
    );
    expect(adminBlocked.status).toBe(404);

    // (b) restrictedOnBind = true -> non-owner Space member gets 404 & DTO omits attachments
    await database.db
      .update(spaceDiscussionMessages)
      .set({ restrictedOnBind: true })
      .where(and(eq(spaceDiscussionMessages.id, msgId), eq(spaceDiscussionMessages.discussionId, discId)));

    mockedSessionUser = member;
    const bindBlocked = await getSpaceAttachment(
      new NextRequest(`http://localhost:3000/api/space-discussions/${discId}/attachments/${attId}`),
      { params: Promise.resolve({ discussionId: discId, attachmentId: attId }) },
    );
    expect(bindBlocked.status).toBe(404);
    const restrictedList = await listSpaceDiscussionMessages(db, member, discId, { limit: 10 });
    const restrictedDto = restrictedList.items.find((m) => m.id === msgId);
    expect(restrictedDto?.restricted).toBe(true);
    expect(restrictedDto?.attachments).toBeUndefined();

    // (c) visibilityRefs referencing a private project member cannot see -> 404 & DTO omits attachments
    const hiddenProject = await seedProjectRow(database.db);
    await database.db
      .update(spaceDiscussionMessages)
      .set({
        restrictedOnBind: false,
        visibilityRefs: [
          {
            sourceKind: "project",
            projectId: hiddenProject.id,
            sourceId: hiddenProject.id,
            sourceRevision: null,
          },
        ],
      })
      .where(and(eq(spaceDiscussionMessages.id, msgId), eq(spaceDiscussionMessages.discussionId, discId)));

    mockedSessionUser = member;
    const refBlocked = await getSpaceAttachment(
      new NextRequest(`http://localhost:3000/api/space-discussions/${discId}/attachments/${attId}`),
      { params: Promise.resolve({ discussionId: discId, attachmentId: attId }) },
    );
    expect(refBlocked.status).toBe(404);
    const refList = await listSpaceDiscussionMessages(db, member, discId, { limit: 10 });
    const refDto = refList.items.find((m) => m.id === msgId);
    expect(refDto?.restricted).toBe(true);
    expect(refDto?.attachments).toBeUndefined();
  });
});
