import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { PromptContentBlock } from "@/lib/supervisor-client";

import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  dialogueAttachments,
  librarianMessages,
  librarianTurns,
} from "@/lib/db/schema";
import {
  clearLibrarianHistory,
  previewLibrarianClear,
} from "@/lib/librarian/clear-history";
import { withdrawMessage } from "@/lib/librarian/conversation";
import { requestLibrarianReset } from "@/lib/librarian/reset";
import { runLibrarianRetention } from "@/lib/librarian/retention";
import * as librarianRuntime from "@/lib/librarian/runtime";
import {
  getLibrarianWorkView,
  librarianMessageDtos,
} from "@/lib/librarian/view";
import { listMessages } from "@/lib/librarian/conversation";
import { POST as postLibrarianMessage } from "@/app/api/librarian/messages/route";
import { GET as getLibrarianAttachment } from "@/app/api/librarian/attachments/[attachmentId]/route";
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
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let db: NodePgDatabase;
let fake: FakeExecutionHost;
let hosts: ExecutionHosts;
let running: Promise<void>[] = [];
let capturedContentBlocks: Array<readonly PromptContentBlock[] | undefined> = [];
let suppressAutoDispatch = false;
let sessionUser: { id: string; role: "member" | "admin" } = {
  id: "",
  role: "member",
};

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();
  return {
    ...actual,
    requireActiveSession: async () => sessionUser,
  };
});
vi.mock("@/lib/librarian/pool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/librarian/pool")>();
  return {
    ...actual,
    dispatchLibrarianTurn: (turnId: string) => {
      if (suppressAutoDispatch) {
        return Promise.resolve();
      }
      const p = librarianRuntime.startLibrarianTurn(turnId, {
        db: db as unknown as Db,
        hosts,
      });
      running.push(p);
      return p;
    },
  };
});

async function makePngFile(name: string, r: number): Promise<File> {
  const buf = await sharp({
    create: { width: 12, height: 12, channels: 4, background: { r, g: 90, b: 140, alpha: 1 } },
  })
    .png()
    .toBuffer();
  return new File([new Uint8Array(buf)], name, { type: "image/png" });
}

function makeMultipartPost(
  payload: Record<string, unknown>,
  files: File[],
  headers: Record<string, string> = { origin: "http://localhost:3000" },
): NextRequest {
  const form = new FormData();
  form.set("payload", JSON.stringify(payload));
  for (const f of files) form.append("files", f);
  return new NextRequest("http://localhost:3000/api/librarian/messages", {
    method: "POST",
    headers,
    body: form,
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10 && running.length > 0; i += 1) {
    const batch = running;
    running = [];
    await Promise.allSettled(batch);
  }
}

beforeAll(async () => {
  database = await startMainPostgresTestDb({ databaseName: "librarian_attachments" });
  db = database.db as unknown as NodePgDatabase;
  fake = createFakeExecutionHost();
  ({ hosts } = await fakeExecutionHosts(db as unknown as Db, { fake }));
  await seedLibrarianPlatform(db);
}, 180_000);

afterAll(async () => {
  try {
    await settle();
  } finally {
    await database?.stop();
  }
});

beforeEach(async () => {
  suppressAutoDispatch = false;
  await settle();
  capturedContentBlocks = [];
  fake.setPromptBehavior(async (ctx) => {
    capturedContentBlocks.push(ctx.envelope.payload.contentBlocks);
    return { stopReason: "end_turn", meta: null };
  });
  fake.setStreamEvents([
    {
      type: "session.update",
      sessionId: "fake",
      monotonicId: 1,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Looks good!" },
      },
    },
  ]);
});

describe("Personal Librarian clipboard image attachments", () => {
  it("IT-CLIP-09 accepts image-only first message, projects attachments, and materializes runtime_object contentBlocks in startLibrarianTurn", async () => {
    const ownerId = await seedActiveUser(db);
    sessionUser = { id: ownerId, role: "member" };

    const png = await makePngFile("screenshot.png", 210);
    const clientMessageId = randomUUID();
    const res = await postLibrarianMessage(
      makeMultipartPost({ clientMessageId, body: "" }, [png]),
    );
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.message.body).toBe("");
    expect(body.message.attachments).toHaveLength(1);
    expect(body.message.attachments[0]).toMatchObject({
      fileName: "screenshot.png",
      mediaType: "image/png",
      width: 12,
      height: 12,
    });

    await settle();

    // Verify ACP prompt received runtime_object contentBlock
    expect(capturedContentBlocks.length).toBeGreaterThanOrEqual(1);
    const blocks = capturedContentBlocks[0] ?? [];
    expect(blocks.some((b) => b.type === "runtime_object" && b.mimeType === "image/png")).toBe(true);

    // Verify history DTO projects the attachment
    const page = await listMessages(ownerId, { limit: 20 }, db as unknown as Db);
    const dtos = await librarianMessageDtos(page.messages, ownerId, db as unknown as Db);
    const ownerDto = dtos.find((m) => m.id === body.message.id);
    expect(ownerDto?.attachments).toHaveLength(1);
  });

  it("IT-CLIP-09 materializes attachments on promoted queued turns and startLibrarianTurn retries (startAttempts > 1)", async () => {
    const ownerId = await seedActiveUser(db);
    sessionUser = { id: ownerId, role: "member" };

    // 1. Hold turn 1 in flight so turn 2 queues behind it
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });
    let enteredTurn1!: () => void;
    const turn1Entered = new Promise<void>((resolve) => {
      enteredTurn1 = resolve;
    });
    let promptCalls = 0;
    fake.setPromptBehavior(async (ctx) => {
      promptCalls += 1;
      capturedContentBlocks.push(ctx.envelope.payload.contentBlocks);
      if (promptCalls === 1) {
        enteredTurn1();
        await turn1Gate;
      }
      return { stopReason: "end_turn", meta: null };
    });

    const png1 = await makePngFile("turn1.png", 30);
    const png2 = await makePngFile("queued-shot.png", 120);
    const png3 = await makePngFile("retry-shot.png", 220);

    const r1 = await postLibrarianMessage(
      makeMultipartPost({ clientMessageId: randomUUID(), body: "first turn" }, [png1]),
    );
    expect(r1.status).toBe(202);
    await turn1Entered;

    try {
      const r2 = await postLibrarianMessage(
        makeMultipartPost({ clientMessageId: randomUUID(), body: "" }, [png2]),
      );
      expect(r2.status).toBe(202);
      const j2 = await r2.json();
      expect(j2.turn.status).toBe("queued");
    } finally {
      releaseTurn1();
    }

    // Releasing turn 1 promotes queued turn 2 and delivers queued-shot.png
    await settle();
    expect(capturedContentBlocks).toHaveLength(2);
    const turn1Block = capturedContentBlocks[0]?.find((b) => b.type === "runtime_object");
    const turn2Block = capturedContentBlocks[1]?.find((b) => b.type === "runtime_object");
    expect(turn1Block).toMatchObject({ type: "runtime_object", name: "turn1.png" });
    expect(turn2Block).toMatchObject({ type: "runtime_object", name: "queued-shot.png" });
    expect(turn2Block && "objectId" in turn2Block ? turn2Block.objectId : null).not.toBe(
      turn1Block && "objectId" in turn1Block ? turn1Block.objectId : null,
    );

    // 2. Simulate an interrupted start attempt (startAttempts=1, expired startLeaseAt)
    // and verify startLibrarianTurn retries at startAttempts=2 and materializes retry-shot.png
    suppressAutoDispatch = true;
    const r3 = await postLibrarianMessage(
      makeMultipartPost({ clientMessageId: randomUUID(), body: "" }, [png3]),
    );
    suppressAutoDispatch = false;
    expect(r3.status).toBe(202);
    const j3 = await r3.json();
    const turn3Id = j3.turn.id as string;

    const [completedTurn] = await db
      .select({
        runnerSnapshot: librarianTurns.runnerSnapshot,
        contextSnapshotId: librarianTurns.contextSnapshotId,
      })
      .from(librarianTurns)
      .where(eq(librarianTurns.status, "completed"))
      .limit(1);
    expect(completedTurn?.runnerSnapshot).toBeTruthy();
    expect(completedTurn?.contextSnapshotId).toBeTruthy();

    await db
      .update(librarianTurns)
      .set({
        status: "running",
        startedAt: new Date(Date.now() - 120_000),
        runnerSnapshot: completedTurn!.runnerSnapshot,
        contextSnapshotId: completedTurn!.contextSnapshotId,
        deadlineAt: new Date(Date.now() + 600_000),
        startAttempts: 1,
        startLeaseAt: new Date(Date.now() - 120_000),
      })
      .where(eq(librarianTurns.id, turn3Id));

    await librarianRuntime.startLibrarianTurn(turn3Id, {
      db: db as unknown as Db,
      hosts,
    });
    await settle();

    const [turn3Row] = await db
      .select({ status: librarianTurns.status, startAttempts: librarianTurns.startAttempts })
      .from(librarianTurns)
      .where(eq(librarianTurns.id, turn3Id));
    expect(turn3Row?.status).toBe("completed");
    expect(turn3Row?.startAttempts).toBe(2);
    expect(capturedContentBlocks).toHaveLength(3);
    expect(
      capturedContentBlocks[2]?.some(
        (b) => b.type === "runtime_object" && b.name === "retry-shot.png",
      ),
    ).toBe(true);
  });

  it("IT-EDGE-CLIP-03 replays identical clientMessageId (200), rejects attachment mismatch (409), and blocks cross-site multipart (403)", async () => {
    const ownerId = await seedActiveUser(db);
    sessionUser = { id: ownerId, role: "member" };

    const pngA = await makePngFile("shot.png", 40);
    const pngB = await makePngFile("shot.png", 180);

    // Cross-site CSRF refusal
    const csrfRes = await postLibrarianMessage(
      makeMultipartPost({ clientMessageId: randomUUID(), body: "" }, [pngA], {
        origin: "https://evil.example",
      }),
    );
    expect(csrfRes.status).toBe(403);

    const clientMessageId = randomUUID();
    const first = await postLibrarianMessage(
      makeMultipartPost({ clientMessageId, body: "check this" }, [pngA]),
    );
    expect(first.status).toBe(202);
    await settle();

    // Identical replay -> 200
    const replay = await postLibrarianMessage(
      makeMultipartPost({ clientMessageId, body: "check this" }, [pngA]),
    );
    expect(replay.status).toBe(200);
    const replayJson = await replay.json();
    expect(replayJson.message.attachments).toHaveLength(1);

    // Different attachment with same clientMessageId -> 409 CONFLICT
    const conflict = await postLibrarianMessage(
      makeMultipartPost({ clientMessageId, body: "check this" }, [pngB]),
    );
    expect(conflict.status).toBe(409);
  });

  it("IT-EDGE-CLIP-04 enforces owner-only preview (404 for other user & global admin), clears bytes on withdraw and reset, and cascades on clearLibrarianHistory", async () => {
    const ownerId = await seedActiveUser(db);
    const otherUserId = await seedActiveUser(db);
    const adminId = await seedActiveUser(db, { role: "admin" });
    sessionUser = { id: ownerId, role: "member" };

    // Hold turn 1 in flight so turn 2 & turn 3 stay queued
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let enteredTurn!: () => void;
    const turnEntered = new Promise<void>((resolve) => {
      enteredTurn = resolve;
    });
    fake.setPromptBehavior(async (ctx) => {
      capturedContentBlocks.push(ctx.envelope.payload.contentBlocks);
      enteredTurn();
      await turnGate;
      return { stopReason: "end_turn", meta: null };
    });

    const png1 = await makePngFile("one.png", 10);
    const png2 = await makePngFile("two.png", 90);
    const png3 = await makePngFile("three.png", 170);

    const r1 = await postLibrarianMessage(
      makeMultipartPost({ clientMessageId: randomUUID(), body: "first" }, [png1]),
    );
    expect(r1.status).toBe(202);
    const j1 = await r1.json();
    const msg1Id = j1.message.id as string;
    const att1Id = j1.message.attachments[0].id as string;
    await turnEntered;

    let msg2Id = "";
    let att2Id = "";
    let att3Id = "";
    try {
      // Queue message 2 (for withdraw) and message 3 (for reset)
      const r2 = await postLibrarianMessage(
        makeMultipartPost({ clientMessageId: randomUUID(), body: "queued withdraw" }, [png2]),
      );
      expect(r2.status).toBe(202);
      const j2 = await r2.json();
      msg2Id = j2.message.id as string;
      att2Id = j2.message.attachments[0].id as string;

      const r3 = await postLibrarianMessage(
        makeMultipartPost({ clientMessageId: randomUUID(), body: "queued reset" }, [png3]),
      );
      expect(r3.status).toBe(202);
      const j3 = await r3.json();
      att3Id = j3.message.attachments[0].id as string;

      // Queued messages projection includes attachments
      const workView = await getLibrarianWorkView(ownerId, db as unknown as Db);
      const queuedDto = workView.queuedMessages.find((m) => m.id === msg2Id);
      expect(queuedDto?.attachments).toHaveLength(1);

      // Owner preview -> 200 image/png with sandboxed CSP
      const ownerPreview = await getLibrarianAttachment(
        new NextRequest(`http://localhost:3000/api/librarian/attachments/${att1Id}`),
        { params: Promise.resolve({ attachmentId: att1Id }) },
      );
      expect(ownerPreview.status).toBe(200);
      expect(ownerPreview.headers.get("content-type")).toBe("image/png");
      expect(ownerPreview.headers.get("content-security-policy")).toContain("sandbox");

      // Other user -> 404
      sessionUser = { id: otherUserId, role: "member" };
      const otherPreview = await getLibrarianAttachment(
        new NextRequest(`http://localhost:3000/api/librarian/attachments/${att1Id}`),
        { params: Promise.resolve({ attachmentId: att1Id }) },
      );
      expect(otherPreview.status).toBe(404);

      // Global admin (not owner) -> 404
      sessionUser = { id: adminId, role: "admin" };
      const adminPreview = await getLibrarianAttachment(
        new NextRequest(`http://localhost:3000/api/librarian/attachments/${att1Id}`),
        { params: Promise.resolve({ attachmentId: att1Id }) },
      );
      expect(adminPreview.status).toBe(404);

      // Withdraw message 2 -> clears bytes & preview returns 404
      sessionUser = { id: ownerId, role: "member" };
      await withdrawMessage(ownerId, msg2Id, db as unknown as Db);
      const [att2Row] = await db
        .select({ contentBytes: dialogueAttachments.contentBytes })
        .from(dialogueAttachments)
        .where(eq(dialogueAttachments.id, att2Id));
      expect(att2Row?.contentBytes).toBeNull();
      const withdrawnPreview = await getLibrarianAttachment(
        new NextRequest(`http://localhost:3000/api/librarian/attachments/${att2Id}`),
        { params: Promise.resolve({ attachmentId: att2Id }) },
      );
      expect(withdrawnPreview.status).toBe(404);

      // Request reset while message 3 is still queued, then release turn 1
      const resetPromise = requestLibrarianReset(ownerId, db as unknown as Db);
      releaseTurn();
      await resetPromise;
    } finally {
      releaseTurn();
    }
    await settle();

    const [att3Row] = await db
      .select({ contentBytes: dialogueAttachments.contentBytes })
      .from(dialogueAttachments)
      .where(eq(dialogueAttachments.id, att3Id));
    expect(att3Row?.contentBytes).toBeNull();
    const resetPreview = await getLibrarianAttachment(
      new NextRequest(`http://localhost:3000/api/librarian/attachments/${att3Id}`),
      { params: Promise.resolve({ attachmentId: att3Id }) },
    );
    expect(resetPreview.status).toBe(404);

    // runLibrarianRetention cascades aged messages with dialogue_attachments cleanly without FK error (EDGE-CLIP-04)
    const agedDate = new Date(Date.now() - 400 * 86_400_000);
    await db
      .update(librarianMessages)
      .set({ createdAt: agedDate })
      .where(eq(librarianMessages.id, msg1Id));
    const retentionTotals = await runLibrarianRetention(db as unknown as Db);
    expect(retentionTotals.messages).toBeGreaterThanOrEqual(1);
    const remainingAfterRetention = await db
      .select({ id: dialogueAttachments.id })
      .from(dialogueAttachments)
      .where(eq(dialogueAttachments.id, att1Id));
    expect(remainingAfterRetention).toHaveLength(0);

    // clearLibrarianHistory cascades remaining messages cleanly without FK error
    const preview = await previewLibrarianClear(ownerId, db as unknown as Db);
    await clearLibrarianHistory(ownerId, preview.previewDigest, db as unknown as Db, hosts);
    const remaining = await db
      .select({ id: dialogueAttachments.id })
      .from(dialogueAttachments)
      .where(eq(dialogueAttachments.id, att3Id));
    expect(remaining).toHaveLength(0);
  });
});
